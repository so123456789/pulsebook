import type { FastifyInstance } from 'fastify';
import type { DbPool } from '../db/pool.js';

export function registerHealthRoutes(app: FastifyInstance, pool: DbPool): void {
  app.get('/healthz', async (_request, reply) => {
    return reply.code(200).send({
      ok: true,
      status: 'ok',
      service: 'pulsebook-api',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/readyz', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      return reply.code(200).send({
        ok: true,
        status: 'ready',
        db: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch {
      return reply.code(503).send({
        ok: false,
        status: 'not_ready',
        db: 'disconnected',
        timestamp: new Date().toISOString(),
      });
    }
  });
}
