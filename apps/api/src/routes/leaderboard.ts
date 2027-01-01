import type { FastifyInstance } from 'fastify';
import type { DbPool } from '../db/pool.js';
import { getLeaderboardEntries } from '../markets/marketQueries.js';

export function registerLeaderboardRoutes(
  app: FastifyInstance,
  pool: DbPool,
): void {
  app.get('/api/leaderboard', async (_request, reply) => {
    const entries = await getLeaderboardEntries(pool);
    return reply.code(200).send({ entries });
  });
}
