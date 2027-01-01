import { startEmbeddedPostgres, type EmbeddedPostgresInstance } from '../../src/db/embedded.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool, type DbPool } from '../../src/db/pool.js';

export interface TestDbContext {
  pool: DbPool;
  connectionString: string;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDbContext> {
  const useExternal =
    Boolean(process.env.DATABASE_URL) && process.env.USE_EMBEDDED_PG !== 'true';

  let embedded: EmbeddedPostgresInstance | null = null;
  let connectionString = process.env.DATABASE_URL ?? '';

  if (!useExternal) {
    embedded = await startEmbeddedPostgres({ persistent: false });
    connectionString = embedded.connectionString;
  }

  const pool = createPool(connectionString, 25);
  await runMigrations(pool);

  const reset = async (): Promise<void> => {
    await pool.query(`
      TRUNCATE TABLE
        audit_logs,
        market_disputes,
        trades,
        orders,
        market_positions,
        ledger_entries,
        ledger_transactions,
        ledger_accounts,
        markets,
        users
      RESTART IDENTITY CASCADE
    `);
  };

  const close = async (): Promise<void> => {
    await pool.end();
    if (embedded) {
      await embedded.stop();
    }
  };

  return {
    pool,
    connectionString,
    reset,
    close,
  };
}
