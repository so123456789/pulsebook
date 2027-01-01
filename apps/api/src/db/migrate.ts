import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADVISORY_LOCK_KEY } from '@pulsebook/shared';
import { startEmbeddedPostgres } from './embedded.js';
import { createPool, type DbPool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function resolveMigrationsDir(): Promise<string> {
  const candidates = [
    path.resolve(__dirname, 'migrations'),
    path.resolve(process.cwd(), 'src', 'db', 'migrations'),
    path.resolve(process.cwd(), 'apps', 'api', 'src', 'db', 'migrations'),
  ];

  for (const dir of candidates) {
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) {
        return dir;
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(`Could not locate SQL migrations directory. Checked: ${candidates.join(', ')}`);
}

export async function runMigrations(pool: DbPool): Promise<string[]> {
  const migrationsDir = await resolveMigrationsDir();
  const entries = await fs.readdir(migrationsDir);
  const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  const appliedNow: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingRes = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    const alreadyApplied = new Set(existingRes.rows.map((r) => r.filename));

    for (const filename of sqlFiles) {
      if (alreadyApplied.has(filename)) {
        continue;
      }

      const fullPath = path.join(migrationsDir, filename);
      const sql = await fs.readFile(fullPath, 'utf8');

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await client.query('COMMIT');
        appliedNow.push(filename);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    }

    return appliedNow;
  } finally {
    await client
      .query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
    client.release();
  }
}

async function runCli(): Promise<void> {
  const useEmbedded = !process.env.DATABASE_URL || process.env.USE_EMBEDDED_PG === 'true';
  let embedded: Awaited<ReturnType<typeof startEmbeddedPostgres>> | null = null;
  let connectionString = process.env.DATABASE_URL;

  try {
    if (useEmbedded) {
      embedded = await startEmbeddedPostgres({ persistent: true });
      connectionString = embedded.connectionString;
    }
    if (!connectionString) {
      throw new Error('DATABASE_URL is required when USE_EMBEDDED_PG is not enabled');
    }

    const pool = createPool(connectionString);
    try {
      const applied = await runMigrations(pool);
      console.log(
        applied.length > 0
          ? `[db:migrate] Applied migrations: ${applied.join(', ')}`
          : '[db:migrate] All migrations already applied',
      );
    } finally {
      await pool.end();
    }
  } finally {
    if (embedded) {
      await embedded.stop();
    }
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli().catch((err) => {
    console.error('[db:migrate] Failed:', err);
    process.exit(1);
  });
}
