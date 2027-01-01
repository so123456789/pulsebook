import { loadConfig } from './config.js';
import {
  startEmbeddedPostgres,
  type EmbeddedPostgresInstance,
} from './db/embedded.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { seedDatabase } from './db/seed.js';
import { createApp } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  let embedded: EmbeddedPostgresInstance | null = null;
  let connectionString = config.DATABASE_URL;

  if (config.USE_EMBEDDED_PG) {
    embedded = await startEmbeddedPostgres({ persistent: true });
    connectionString = embedded.connectionString;
  }

  if (!connectionString) {
    throw new Error('DATABASE_URL is required when USE_EMBEDDED_PG is disabled');
  }

  const pool = createPool(connectionString);

  try {
    const applied = await runMigrations(pool);
    if (applied.length > 0) {
      console.log(`[boot] Applied migrations: ${applied.join(', ')}`);
    }

    if (config.AUTO_SEED_ON_BOOT) {
      const seedRes = await seedDatabase(pool);
      if (seedRes.seeded) {
        console.log('[boot] Seeded demo accounts and initial markets');
      }
    }

    const { app } = await createApp({ pool, config });
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
    console.log(`[boot] PulseBook API listening on port ${config.PORT}`);

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log(`[shutdown] Received ${signal}, closing gracefully...`);
      try {
        await app.close();
      } catch (err) {
        console.error('[shutdown] Error closing Fastify app:', err);
      }
      try {
        await pool.end();
      } catch (err) {
        console.error('[shutdown] Error closing DB pool:', err);
      }
      if (embedded) {
        try {
          await embedded.stop();
        } catch (err) {
          console.error('[shutdown] Error stopping embedded Postgres:', err);
        }
      }
      process.exit(0);
    };

    process.on('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
    process.on('SIGINT', () => {
      void shutdown('SIGINT');
    });
  } catch (err) {
    await pool.end().catch(() => undefined);
    if (embedded) {
      await embedded.stop().catch(() => undefined);
    }
    throw err;
  }
}

main().catch((err) => {
  console.error('[boot] Fatal startup error:', err);
  process.exit(1);
});
