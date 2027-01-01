import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type EmbeddedPostgresType from 'embedded-postgres';

export interface EmbeddedPostgresOptions {
  databaseDir?: string;
  databaseName?: string;
  user?: string;
  password?: string;
  persistent?: boolean;
  verbose?: boolean;
}

export interface EmbeddedPostgresInstance {
  connectionString: string;
  port: number;
  databaseDir: string;
  stop: () => Promise<void>;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate free TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function startEmbeddedPostgres(
  options: EmbeddedPostgresOptions = {},
): Promise<EmbeddedPostgresInstance> {
  const { default: EmbeddedPostgres } = (await import('embedded-postgres')) as {
    default: typeof EmbeddedPostgresType;
  };

  const persistent = options.persistent ?? false;
  const databaseName = options.databaseName ?? 'pulsebook';
  const user = options.user ?? 'postgres';
  const password = options.password ?? 'pulsebook_local';
  const databaseDir =
    options.databaseDir ??
    (persistent
      ? path.resolve(process.cwd(), '.embedded-pg', 'dev')
      : path.join(os.tmpdir(), `pulsebook-pg-${randomUUID()}`));

  await fs.mkdir(databaseDir, { recursive: true });
  const port = await getFreePort();
  const verbose = options.verbose ?? process.env.DEBUG_EMBEDDED_PG === 'true';

  const pgServer = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    authMethod: 'password',
    persistent,
    onLog: verbose ? (msg) => console.log(`[embedded-pg] ${msg}`) : () => undefined,
    onError: (err) => console.error('[embedded-pg:error]', err),
  });

  const pgVersionPath = path.join(databaseDir, 'PG_VERSION');
  const alreadyInitialised = await fileExists(pgVersionPath);

  if (!alreadyInitialised) {
    await pgServer.initialise();
  }

  await pgServer.start();

  try {
    await pgServer.createDatabase(databaseName);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.toLowerCase().includes('already exists')) {
      await pgServer.stop().catch(() => undefined);
      throw err;
    }
  }

  const connectionString = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(
    password,
  )}@127.0.0.1:${port}/${encodeURIComponent(databaseName)}`;

  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    await pgServer.stop();
    if (!persistent) {
      await fs.rm(databaseDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  return {
    connectionString,
    port,
    databaseDir,
    stop,
  };
}
