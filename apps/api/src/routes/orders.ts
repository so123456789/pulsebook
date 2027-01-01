import type { FastifyInstance } from 'fastify';
import {
  orderQuerySchema,
  placeOrderRequestSchema,
  uuidSchema,
  type CanonicalSide,
  type OrderOutcome,
  type OrderSide,
  type OrderStatus,
  type OrderType,
} from '@pulsebook/shared';
import type { createAuthHooks } from '../auth/middleware.js';
import type { DbPool } from '../db/pool.js';
import { getUserCashBalances } from '../ledger/ledgerService.js';
import { buildOrderBookSnapshot, mapOrderRow } from '../markets/marketQueries.js';
import { cancelOrder, placeOrder } from '../matching/matchingEngine.js';
import type { WsHub } from '../ws/wsHub.js';
import { handleDomainError } from './markets.js';

export interface OrdersRoutesDeps {
  pool: DbPool;
  authHooks: ReturnType<typeof createAuthHooks>;
  wsHub: WsHub;
}

export function registerOrdersRoutes(
  app: FastifyInstance,
  deps: OrdersRoutesDeps,
): void {
  const { pool, authHooks, wsHub } = deps;

  app.post(
    '/api/markets/:id/orders',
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

      const parsed = placeOrderRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid order payload',
            issues: parsed.error.issues,
          },
        });
      }

      try {
        const result = await placeOrder(pool, {
          marketId: idParsed.data,
          userId: request.authUser!.id,
          side: parsed.data.side,
          outcome: parsed.data.outcome,
          orderType: parsed.data.orderType,
          priceCents:
            parsed.data.orderType === 'LIMIT' ? (parsed.data.priceCents ?? null) : null,
          quantity: parsed.data.quantity,
        });

        const { orderBook, lastPriceCents } = await buildOrderBookSnapshot(
          pool,
          idParsed.data,
        );
        wsHub.broadcastOrderbookSnapshot(idParsed.data, orderBook, lastPriceCents);

        for (const trade of result.trades) {
          wsHub.broadcastTradeExecuted(idParsed.data, trade);
        }

        const client = await pool.connect();
        try {
          for (const uid of result.affectedUserIds) {
            if (uid === request.authUser!.id) {
              wsHub.broadcastPortfolioUpdated(
                uid,
                result.availableBalanceCents,
                result.heldBalanceCents,
              );
            } else {
              const cash = await getUserCashBalances(client, uid);
              wsHub.broadcastPortfolioUpdated(
                uid,
                cash.availableBalanceCents,
                cash.heldBalanceCents,
              );
            }
          }
        } finally {
          client.release();
        }

        return reply.code(201).send({
          order: result.order,
          trades: result.trades,
          availableBalanceCents: result.availableBalanceCents,
          heldBalanceCents: result.heldBalanceCents,
        });
      } catch (err) {
        if (handleDomainError(err, reply)) {
          return;
        }
        throw err;
      }
    },
  );

  app.delete(
    '/api/orders/:id',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Order ID must be a valid UUID',
          },
        });
      }

      try {
        const result = await cancelOrder(pool, {
          orderId: idParsed.data,
          actorUserId: request.authUser!.id,
          actorRole: request.authUser!.role,
        });

        const { orderBook, lastPriceCents } = await buildOrderBookSnapshot(
          pool,
          result.order.marketId,
        );
        wsHub.broadcastOrderbookSnapshot(
          result.order.marketId,
          orderBook,
          lastPriceCents,
        );
        wsHub.broadcastPortfolioUpdated(
          result.order.userId,
          result.availableBalanceCents,
          result.heldBalanceCents,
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

  app.get(
    '/api/orders',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const parsed = orderQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid order query parameters',
            issues: parsed.error.issues,
          },
        });
      }

      const conditions = ['user_id = $1'];
      const values: unknown[] = [request.authUser!.id];

      if (parsed.data.marketId) {
        values.push(parsed.data.marketId);
        conditions.push(`market_id = $${values.length}`);
      }
      if (parsed.data.status) {
        values.push(parsed.data.status);
        conditions.push(`status = $${values.length}`);
      }

      const res = await pool.query<{
        id: string;
        market_id: string;
        user_id: string;
        side: OrderSide;
        outcome: OrderOutcome;
        order_type: OrderType;
        price_cents: number | null;
        canonical_side: CanonicalSide;
        canonical_price: number | null;
        quantity: number;
        filled_quantity: number;
        remaining_quantity: number;
        held_cents: number;
        status: OrderStatus;
        cancel_reason: string | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT *
         FROM orders
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 200`,
        values,
      );

      return reply.code(200).send({
        orders: res.rows.map(mapOrderRow),
      });
    },
  );
}
