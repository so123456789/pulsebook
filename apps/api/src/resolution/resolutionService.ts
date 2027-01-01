import { randomUUID } from 'node:crypto';
import {
  VC_CENTS,
  VOID_SETTLEMENT_CENTS,
  type DisputeDto,
  type DisputeStatus,
  type MarketOutcome,
  type MarketStatus,
} from '@pulsebook/shared';
import {
  ensureAndLockMarketPositions,
  lockLedgerAccountsSorted,
  lockMarketForUpdate,
  toSafeInt,
  withTransaction,
  type DbPool,
} from '../db/pool.js';
import {
  LedgerInvariantError,
  getMarketEscrowAccountId,
  postLedgerTransaction,
} from '../ledger/ledgerService.js';
import {
  MarketNotFoundError,
  MatchingEngineError,
  cancelAllOpenOrdersForLockedMarket,
} from '../matching/matchingEngine.js';

export class ResolutionError extends MatchingEngineError {
  constructor(statusCode: number, code: string, message: string) {
    super(statusCode, code, message);
    this.name = 'ResolutionError';
  }
}

export interface CloseMarketInput {
  marketId: string;
  actorId: string;
}

export interface CloseMarketResult {
  marketId: string;
  status: MarketStatus;
  cancelledOrderCount: number;
  affectedUserIds: string[];
}

export interface ProposeResolutionInput {
  marketId: string;
  actorId: string;
  outcome: MarketOutcome;
  resolutionNotes: string;
  resolutionEvidenceUrl?: string | null;
}

export interface ProposeResolutionResult {
  marketId: string;
  status: MarketStatus;
  proposedOutcome: MarketOutcome;
  disputeDeadline: string;
  cancelledOrderCount: number;
  affectedUserIds: string[];
}

export interface FileDisputeInput {
  marketId: string;
  disputerId: string;
  reason: string;
  evidenceUrl?: string | null;
}

export interface FileDisputeResult {
  dispute: DisputeDto;
  marketStatus: MarketStatus;
}

export interface ResolveMarketInput {
  marketId: string;
  actorId: string;
  outcome: MarketOutcome;
  resolutionNotes?: string;
  resolutionEvidenceUrl?: string | null;
}

export interface ResolveMarketResult {
  marketId: string;
  status: MarketStatus;
  resolvedOutcome: MarketOutcome;
  totalPayoutCents: number;
  settledUserIds: string[];
  disputesUpdatedCount: number;
}

export async function closeMarket(
  pool: DbPool,
  input: CloseMarketInput,
): Promise<CloseMarketResult> {
  return withTransaction(pool, async (client) => {
    const market = await lockMarketForUpdate(client, input.marketId);
    if (!market) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (market.status !== 'OPEN') {
      throw new ResolutionError(
        409,
        'INVALID_MARKET_STATUS',
        `Cannot close market in status ${market.status}`,
      );
    }

    const { cancelledCount, affectedUserIds } = await cancelAllOpenOrdersForLockedMarket(
      client,
      input.marketId,
      'MARKET_CLOSED',
    );

    await client.query(`UPDATE markets SET status = 'CLOSED' WHERE id = $1`, [input.marketId]);

    await client.query(
      `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'MARKET_CLOSE', 'MARKET', $3, $4::jsonb)`,
      [
        randomUUID(),
        input.actorId,
        input.marketId,
        JSON.stringify({ cancelledOrderCount: cancelledCount }),
      ],
    );

    return {
      marketId: input.marketId,
      status: 'CLOSED',
      cancelledOrderCount: cancelledCount,
      affectedUserIds,
    };
  });
}

export async function proposeResolution(
  pool: DbPool,
  input: ProposeResolutionInput,
): Promise<ProposeResolutionResult> {
  return withTransaction(pool, async (client) => {
    const market = await lockMarketForUpdate(client, input.marketId);
    if (!market) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (market.status !== 'OPEN' && market.status !== 'CLOSED') {
      throw new ResolutionError(
        409,
        'INVALID_MARKET_STATUS',
        `Cannot propose resolution for market in status ${market.status}`,
      );
    }

    let cancelledOrderCount = 0;
    let affectedUserIds: string[] = [];
    if (market.status === 'OPEN') {
      const cancelRes = await cancelAllOpenOrdersForLockedMarket(
        client,
        input.marketId,
        'MARKET_RESOLUTION_PROPOSED',
      );
      cancelledOrderCount = cancelRes.cancelledCount;
      affectedUserIds = cancelRes.affectedUserIds;
    }

    const updateRes = await client.query<{ dispute_deadline: Date }>(
      `UPDATE markets
       SET status = 'PROPOSED_RESOLUTION',
           proposed_outcome = $2,
           resolution_notes = $3,
           resolution_evidence_url = $4,
           proposed_by = $5,
           proposed_at = NOW(),
           dispute_deadline = NOW() + INTERVAL '24 hours'
       WHERE id = $1
       RETURNING dispute_deadline`,
      [
        input.marketId,
        input.outcome,
        input.resolutionNotes,
        input.resolutionEvidenceUrl ?? null,
        input.actorId,
      ],
    );

    const disputeDeadline = updateRes.rows[0]!.dispute_deadline.toISOString();

    await client.query(
      `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'PROPOSE_RESOLUTION', 'MARKET', $3, $4::jsonb)`,
      [
        randomUUID(),
        input.actorId,
        input.marketId,
        JSON.stringify({
          proposedOutcome: input.outcome,
          cancelledOrderCount,
          disputeDeadline,
        }),
      ],
    );

    return {
      marketId: input.marketId,
      status: 'PROPOSED_RESOLUTION',
      proposedOutcome: input.outcome,
      disputeDeadline,
      cancelledOrderCount,
      affectedUserIds,
    };
  });
}

export async function fileDispute(
  pool: DbPool,
  input: FileDisputeInput,
): Promise<FileDisputeResult> {
  return withTransaction(pool, async (client) => {
    const market = await lockMarketForUpdate(client, input.marketId);
    if (!market) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (market.status !== 'PROPOSED_RESOLUTION' && market.status !== 'DISPUTED') {
      throw new ResolutionError(
        409,
        'INVALID_MARKET_STATUS',
        `Cannot dispute market in status ${market.status}`,
      );
    }

    if (market.proposed_by === input.disputerId) {
      throw new ResolutionError(
        403,
        'SELF_DISPUTE_FORBIDDEN',
        'The moderator who proposed the resolution cannot dispute their own proposal',
      );
    }

    const disputeId = randomUUID();
    let createdAt: Date;
    try {
      const insertRes = await client.query<{ created_at: Date }>(
        `INSERT INTO market_disputes (
           id, market_id, disputer_id, reason, evidence_url, status
         )
         VALUES ($1, $2, $3, $4, $5, 'OPEN')
         RETURNING created_at`,
        [
          disputeId,
          input.marketId,
          input.disputerId,
          input.reason,
          input.evidenceUrl ?? null,
        ],
      );
      createdAt = insertRes.rows[0]!.created_at;
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        throw new ResolutionError(
          409,
          'DUPLICATE_DISPUTE',
          'You already have an open dispute on this market',
        );
      }
      throw err;
    }

    if (market.status === 'PROPOSED_RESOLUTION') {
      await client.query(`UPDATE markets SET status = 'DISPUTED' WHERE id = $1`, [
        input.marketId,
      ]);
    }

    const userRes = await client.query<{ username: string }>(
      `SELECT username FROM users WHERE id = $1`,
      [input.disputerId],
    );
    const disputerUsername = userRes.rows[0]?.username ?? 'unknown';

    await client.query(
      `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'FILE_DISPUTE', 'MARKET', $3, $4::jsonb)`,
      [
        randomUUID(),
        input.disputerId,
        input.marketId,
        JSON.stringify({ disputeId }),
      ],
    );

    return {
      dispute: {
        id: disputeId,
        marketId: input.marketId,
        disputerId: input.disputerId,
        disputerUsername,
        reason: input.reason,
        evidenceUrl: input.evidenceUrl ?? null,
        status: 'OPEN',
        reviewerId: null,
        resolutionComment: null,
        createdAt: createdAt.toISOString(),
        reviewedAt: null,
      },
      marketStatus: 'DISPUTED',
    };
  });
}

export async function resolveMarket(
  pool: DbPool,
  input: ResolveMarketInput,
): Promise<ResolveMarketResult> {
  return withTransaction(pool, async (client) => {
    // Level 1: Lock market
    const market = await lockMarketForUpdate(client, input.marketId);
    if (!market) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (market.status !== 'PROPOSED_RESOLUTION' && market.status !== 'DISPUTED') {
      throw new ResolutionError(
        409,
        'INVALID_MARKET_STATUS',
        `Cannot resolve market in status ${market.status}`,
      );
    }

    const metaRes = await client.query<{ dispute_deadline: Date | null }>(
      `SELECT dispute_deadline FROM markets WHERE id = $1`,
      [input.marketId],
    );
    const disputeDeadline = metaRes.rows[0]?.dispute_deadline ?? null;
    const resolvedBeforeDisputeDeadline =
      disputeDeadline !== null && Date.now() < new Date(disputeDeadline).getTime();

    // Update all OPEN disputes
    const disputeFinalStatus: DisputeStatus =
      market.proposed_outcome !== null && input.outcome !== market.proposed_outcome
        ? 'UPHELD'
        : 'REJECTED';

    const disputeComment =
      disputeFinalStatus === 'UPHELD'
        ? `Dispute upheld: final outcome set to ${input.outcome} (proposed was ${market.proposed_outcome})`
        : `Dispute rejected: final outcome confirmed as ${input.outcome}`;

    const disputeRes = await client.query(
      `UPDATE market_disputes
       SET status = $2,
           reviewer_id = $3,
           resolution_comment = $4,
           reviewed_at = NOW()
       WHERE market_id = $1 AND status = 'OPEN'`,
      [input.marketId, disputeFinalStatus, input.actorId, disputeComment],
    );
    const disputesUpdatedCount = disputeRes.rowCount ?? 0;

    // Fetch all position holders for this market
    const posUserRes = await client.query<{ user_id: string }>(
      `SELECT user_id
       FROM market_positions
       WHERE market_id = $1
       ORDER BY user_id ASC`,
      [input.marketId],
    );
    const positionUserIds = posUserRes.rows.map((r) => r.user_id);

    const escrowAccountId = await getMarketEscrowAccountId(client, input.marketId);
    const accountIdsToLock = [escrowAccountId];
    const userAvailableMap = new Map<string, string>();

    if (positionUserIds.length > 0) {
      const accRes = await client.query<{ id: string; user_id: string }>(
        `SELECT id, user_id
         FROM ledger_accounts
         WHERE user_id = ANY($1::uuid[]) AND account_type = 'USER_AVAILABLE'`,
        [positionUserIds],
      );
      for (const row of accRes.rows) {
        userAvailableMap.set(row.user_id, row.id);
        accountIdsToLock.push(row.id);
      }
      for (const uid of positionUserIds) {
        if (!userAvailableMap.has(uid)) {
          throw new ResolutionError(
            500,
            'LEDGER_ACCOUNT_MISSING',
            `Missing USER_AVAILABLE account for user ${uid}`,
          );
        }
      }
    }

    // Level 3: Lock ledger_accounts sorted by id ASC
    const lockedAccounts = await lockLedgerAccountsSorted(client, accountIdsToLock);
    const escrowAccount = lockedAccounts.get(escrowAccountId)!;

    // Level 4: Lock market_positions sorted by user_id ASC
    const lockedPositions = await ensureAndLockMarketPositions(
      client,
      input.marketId,
      positionUserIds,
    );

    const postings: { accountId: string; amountCents: number }[] = [];
    const settledUserIds: string[] = [];
    let totalPayoutCents = 0;

    for (const uid of positionUserIds) {
      const pos = lockedPositions.get(uid)!;
      const totalYes =
        toSafeInt(pos.yes_shares, 'yes_shares') +
        toSafeInt(pos.held_yes_shares, 'held_yes_shares');
      const totalNo =
        toSafeInt(pos.no_shares, 'no_shares') +
        toSafeInt(pos.held_no_shares, 'held_no_shares');

      let payout = 0;
      if (input.outcome === 'YES') {
        payout = totalYes * VC_CENTS;
      } else if (input.outcome === 'NO') {
        payout = totalNo * VC_CENTS;
      } else {
        payout = (totalYes + totalNo) * VOID_SETTLEMENT_CENTS;
      }

      if (payout > 0) {
        totalPayoutCents += payout;
        settledUserIds.push(uid);
        postings.push({
          accountId: userAvailableMap.get(uid)!,
          amountCents: payout,
        });
      }
    }

    const escrowBalance = toSafeInt(escrowAccount.balance, 'escrowBalance');
    if (totalPayoutCents !== escrowBalance) {
      throw new LedgerInvariantError(
        `Settlement payout (${totalPayoutCents}) does not match MARKET_ESCROW (${escrowBalance}) for market ${input.marketId}`,
      );
    }

    if (totalPayoutCents > 0) {
      postings.unshift({
        accountId: escrowAccountId,
        amountCents: -totalPayoutCents,
      });

      await postLedgerTransaction(client, {
        txType: input.outcome === 'VOID' ? 'MARKET_VOID_REFUND' : 'MARKET_SETTLEMENT',
        referenceType: 'MARKET',
        referenceId: input.marketId,
        description: `Market ${input.marketId} resolved as ${input.outcome}`,
        postings,
        lockedAccounts,
      });
    }

    // Zero all position shares for this market
    await client.query(
      `UPDATE market_positions
       SET yes_shares = 0,
           held_yes_shares = 0,
           no_shares = 0,
           held_no_shares = 0
       WHERE market_id = $1`,
      [input.marketId],
    );

    const finalMarketStatus: MarketStatus = input.outcome === 'VOID' ? 'VOIDED' : 'SETTLED';

    await client.query(
      `UPDATE markets
       SET status = $2,
           resolved_outcome = $3,
           resolved_by = $4,
           resolved_at = NOW(),
           resolution_notes = COALESCE($5, resolution_notes),
           resolution_evidence_url = COALESCE($6, resolution_evidence_url)
       WHERE id = $1`,
      [
        input.marketId,
        finalMarketStatus,
        input.outcome,
        input.actorId,
        input.resolutionNotes ?? null,
        input.resolutionEvidenceUrl ?? null,
      ],
    );

    await client.query(
      `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'RESOLVE_MARKET', 'MARKET', $3, $4::jsonb)`,
      [
        randomUUID(),
        input.actorId,
        input.marketId,
        JSON.stringify({
          resolvedOutcome: input.outcome,
          finalMarketStatus,
          totalPayoutCents,
          disputesUpdatedCount,
          resolvedBeforeDisputeDeadline,
        }),
      ],
    );

    return {
      marketId: input.marketId,
      status: finalMarketStatus,
      resolvedOutcome: input.outcome,
      totalPayoutCents,
      settledUserIds: positionUserIds,
      disputesUpdatedCount,
    };
  });
}
