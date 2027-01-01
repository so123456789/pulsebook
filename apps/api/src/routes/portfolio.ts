import type { FastifyInstance } from 'fastify';
import type {
  LedgerAccountType,
  LedgerEntryDto,
  LedgerReferenceType,
  LedgerTxType,
} from '@pulsebook/shared';
import type { createAuthHooks } from '../auth/middleware.js';
import { toSafeInt, type DbPool } from '../db/pool.js';
import { getPortfolioForUser } from '../markets/marketQueries.js';

export interface PortfolioRoutesDeps {
  pool: DbPool;
  authHooks: ReturnType<typeof createAuthHooks>;
}

export function registerPortfolioRoutes(
  app: FastifyInstance,
  deps: PortfolioRoutesDeps,
): void {
  const { pool, authHooks } = deps;

  app.get(
    '/api/portfolio',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const portfolio = await getPortfolioForUser(pool, request.authUser!.id);
      return reply.code(200).send(portfolio);
    },
  );

  app.get(
    '/api/ledger',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const res = await pool.query<{
        id: string;
        transaction_id: string;
        tx_type: LedgerTxType;
        reference_type: LedgerReferenceType;
        reference_id: string;
        description: string;
        account_id: string;
        account_type: LedgerAccountType;
        amount: number;
        balance_after: number;
        created_at: Date;
      }>(
        `SELECT
           le.id,
           le.transaction_id,
           lt.tx_type,
           lt.reference_type,
           lt.reference_id,
           lt.description,
           le.account_id,
           la.account_type,
           le.amount,
           le.balance_after,
           le.created_at
         FROM ledger_entries le
         JOIN ledger_transactions lt ON lt.id = le.transaction_id
         JOIN ledger_accounts la ON la.id = le.account_id
         WHERE la.user_id = $1
         ORDER BY le.created_at DESC, le.id DESC
         LIMIT 200`,
        [request.authUser!.id],
      );

      const entries: LedgerEntryDto[] = res.rows.map((r) => ({
        id: r.id,
        transactionId: r.transaction_id,
        txType: r.tx_type,
        referenceType: r.reference_type,
        referenceId: r.reference_id,
        description: r.description,
        accountId: r.account_id,
        accountType: r.account_type,
        amountCents: toSafeInt(r.amount, 'amount'),
        balanceAfterCents: toSafeInt(r.balance_after, 'balance_after'),
        createdAt: r.created_at.toISOString(),
      }));

      return reply.code(200).send({ entries });
    },
  );
}
