import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  createDisputeRequestSchema,
  createMarketRequestSchema,
  marketListQuerySchema,
  proposeResolutionRequestSchema,
  resolveMarketRequestSchema,
  uuidSchema,
  type MarketOutcome,
} from '@pulsebook/shared';
import type { createAuthHooks } from '../auth/middleware.js';
import { withTransaction, type DbPool } from '../db/pool.js';
import {
  createMarketEscrowAccount,
  getMarketLedgerAudit,
  getUserCashBalances,
} from '../ledger/ledgerService.js';
import {
  buildOrderBookSnapshot,
  getMarketDetail,
  getMarketSummaries,
} from '../markets/marketQueries.js';
import { MatchingEngineError } from '../matching/matchingEngine.js';
import {
  closeMarket,
  fileDispute,
  proposeResolution,
  resolveMarket,
} from '../resolution/resolutionService.js';
import type { WsHub } from '../ws/wsHub.js';

export interface MarketsRoutesDeps {
  pool: DbPool;
  authHooks: ReturnType<typeof createAuthHooks>;
  wsHub: WsHub;
}

function makeSlug(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const suffix = randomBytes(3).toString('hex');
  return `${base || 'market'}-${suffix}`;
}

async function broadcastAffectedUsersPortfolio(
  pool: DbPool,
  wsHub: WsHub,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) {
    return;
  }
  const client = await pool.connect();
  try {
    for (const uid of userIds) {
      const cash = await getUserCashBalances(client, uid);
      wsHub.broadcastPortfolioUpdated(
        uid,
        cash.availableBalanceCents,
        cash.heldBalanceCents,
      );
    }
  } finally {
    client.release();
  }
}

export function handleDomainError(err: unknown, reply: FastifyReply): boolean {
  if (err instanceof MatchingEngineError) {
    void reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
    return true;
  }
  return false;
}

export function registerMarketsRoutes(
  app: FastifyInstance,
  deps: MarketsRoutesDeps,
): void {
  const { pool, authHooks, wsHub } = deps;

  app.get('/api/markets', async (request, reply) => {
    const parsed = marketListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid market filter parameters',
          issues: parsed.error.issues,
        },
      });
    }

    const markets = await getMarketSummaries(pool, parsed.data);
    return reply.code(200).send({ markets });
  });

  app.get('/api/markets/:id', async (request, reply) => {
    const params = request.params as { id?: string };
    const idOrSlug = params.id?.trim();
    if (!idOrSlug || idOrSlug.length > 128) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid market identifier',
        },
      });
    }

    const detail = await getMarketDetail(
      pool,
      idOrSlug,
      request.authUser?.id ?? null,
    );
    if (!detail) {
      return reply.code(404).send({
        error: {
          code: 'MARKET_NOT_FOUND',
          message: 'Market not found',
        },
      });
    }

    return reply.code(200).send(detail);
  });

  app.get('/api/markets/:id/ledger-audit', async (request, reply) => {
    const params = request.params as { id?: string };
    const idParsed = uuidSchema.safeParse(params.id);
    if (!idParsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Market ID must be a valid UUID',
        },
      });
    }

    const client = await pool.connect();
    try {
      const audit = await getMarketLedgerAudit(client, idParsed.data);
      if (!audit) {
        return reply.code(404).send({
          error: {
            code: 'MARKET_NOT_FOUND',
            message: 'Market not found',
          },
        });
      }
      return reply.code(200).send(audit);
    } finally {
      client.release();
    }
  });

  app.post(
    '/api/markets',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const parsed = createMarketRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid market creation payload',
            issues: parsed.error.issues,
          },
        });
      }

      const { title, description, category, closesAt } = parsed.data;
      const closesAtMs = new Date(closesAt).getTime();
      if (!Number.isFinite(closesAtMs) || closesAtMs < Date.now() + 60_000) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'closesAt must be at least 60 seconds in the future',
          },
        });
      }

      const marketId = randomUUID();
      const slug = makeSlug(title);
      const actorId = request.authUser!.id;

      await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO markets (
             id, slug, title, description, category, creator_id, status, closes_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7)`,
          [marketId, slug, title, description, category, actorId, closesAt],
        );

        await createMarketEscrowAccount(client, marketId);

        await client.query(
          `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
           VALUES ($1, $2, 'CREATE_MARKET', 'MARKET', $3, $4::jsonb)`,
          [
            randomUUID(),
            actorId,
            marketId,
            JSON.stringify({ category, closesAt }),
          ],
        );
      });

      wsHub.broadcastMarketStatus(marketId, 'OPEN', null, null);

      const detail = await getMarketDetail(pool, marketId, actorId);
      return reply.code(201).send(detail);
    },
  );

  app.post(
    '/api/markets/:id/close',
    { preHandler: [authHooks.requireRole('MODERATOR', 'ADMIN')] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Market ID must be a valid UUID',
          },
        });
      }

      try {
        const result = await closeMarket(pool, {
          marketId: idParsed.data,
          actorId: request.authUser!.id,
        });

        wsHub.broadcastMarketStatus(result.marketId, 'CLOSED', null, null);
        if (result.cancelledOrderCount > 0) {
          const { orderBook, lastPriceCents } = await buildOrderBookSnapshot(
            pool,
            result.marketId,
          );
          wsHub.broadcastOrderbookSnapshot(
            result.marketId,
            orderBook,
            lastPriceCents,
          );
          await broadcastAffectedUsersPortfolio(
            pool,
            wsHub,
            result.affectedUserIds,
          );
        }

        return reply.code(200).send(result);
      } catch (err) {
        if (handleDomainError(err, reply)) {
          return;
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/markets/:id/propose-resolution',
    { preHandler: [authHooks.requireRole('MODERATOR', 'ADMIN')] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Market ID must be a valid UUID',
          },
        });
      }

      const parsed = proposeResolutionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid propose-resolution payload',
            issues: parsed.error.issues,
          },
        });
      }

      try {
        const result = await proposeResolution(pool, {
          marketId: idParsed.data,
          actorId: request.authUser!.id,
          outcome: parsed.data.outcome,
          resolutionNotes: parsed.data.resolutionNotes,
          resolutionEvidenceUrl: parsed.data.resolutionEvidenceUrl ?? null,
        });

        wsHub.broadcastMarketStatus(
          result.marketId,
          result.status,
          result.proposedOutcome,
          null,
        );
        if (result.cancelledOrderCount > 0) {
          const { orderBook, lastPriceCents } = await buildOrderBookSnapshot(
            pool,
            result.marketId,
          );
          wsHub.broadcastOrderbookSnapshot(
            result.marketId,
            orderBook,
            lastPriceCents,
          );
          await broadcastAffectedUsersPortfolio(
            pool,
            wsHub,
            result.affectedUserIds,
          );
        }

        return reply.code(200).send(result);
      } catch (err) {
        if (handleDomainError(err, reply)) {
          return;
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/markets/:id/dispute',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Market ID must be a valid UUID',
          },
        });
      }

      const parsed = createDisputeRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid dispute payload',
            issues: parsed.error.issues,
          },
        });
      }

      try {
        const result = await fileDispute(pool, {
          marketId: idParsed.data,
          disputerId: request.authUser!.id,
          reason: parsed.data.reason,
          evidenceUrl: parsed.data.evidenceUrl ?? null,
        });

        const marketRes = await pool.query<{ proposed_outcome: MarketOutcome | null }>(
          `SELECT proposed_outcome FROM markets WHERE id = $1`,
          [idParsed.data],
        );

        wsHub.broadcastMarketStatus(
          idParsed.data,
          result.marketStatus,
          marketRes.rows[0]?.proposed_outcome ?? null,
          null,
        );

        return reply.code(201).send(result);
      } catch (err) {
        if (handleDomainError(err, reply)) {
          return;
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/markets/:id/resolve',
    { preHandler: [authHooks.requireRole('MODERATOR', 'ADMIN')] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Market ID must be a valid UUID',
          },
        });
      }

      const parsed = resolveMarketRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid resolve-market payload',
            issues: parsed.error.issues,
          },
        });
      }

      try {
        const result = await resolveMarket(pool, {
          marketId: idParsed.data,
          actorId: request.authUser!.id,
          outcome: parsed.data.outcome,
          resolutionNotes: parsed.data.resolutionNotes,
          resolutionEvidenceUrl: parsed.data.resolutionEvidenceUrl ?? null,
        });

        const marketRes = await pool.query<{ proposed_outcome: MarketOutcome | null }>(
          `SELECT proposed_outcome FROM markets WHERE id = $1`,
          [idParsed.data],
        );

        wsHub.broadcastMarketStatus(
          result.marketId,
          result.status,
          marketRes.rows[0]?.proposed_outcome ?? null,
          result.resolvedOutcome,
        );

        await broadcastAffectedUsersPortfolio(
          pool,
          wsHub,
          result.settledUserIds,
        );

        return reply.code(200).send(result);
      } catch (err) {
        if (handleDomainError(err, reply)) {
          return;
        }
        throw err;
      }
    },
  );
}
