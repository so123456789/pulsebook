import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ADVISORY_LOCK_KEY,
  SIGNUP_GRANT_CENTS,
  type UserRole,
} from '@pulsebook/shared';
import { hashPassword } from '../auth/password.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
  verifySystemInvariants,
} from '../ledger/ledgerService.js';
import { placeOrder } from '../matching/matchingEngine.js';
import { proposeResolution, resolveMarket } from '../resolution/resolutionService.js';
import { startEmbeddedPostgres } from './embedded.js';
import { runMigrations } from './migrate.js';
import { createPool, withTransaction, type DbPool } from './pool.js';

interface SeedAccountSpec {
  email: string;
  username: string;
  role: UserRole;
  isSandbox: boolean;
}

const SEED_ACCOUNTS: SeedAccountSpec[] = [
  {
    email: 'admin@pulsebook.demo',
    username: 'admin_demo',
    role: 'ADMIN',
    isSandbox: true,
  },
  {
    email: 'moderator@pulsebook.demo',
    username: 'moderator_demo',
    role: 'MODERATOR',
    isSandbox: true,
  },
  {
    email: 'trader@pulsebook.demo',
    username: 'trader_demo',
    role: 'TRADER',
    isSandbox: true,
  },
  {
    email: 'alice@pulsebook.demo',
    username: 'alice_mm',
    role: 'TRADER',
    isSandbox: false,
  },
  {
    email: 'bob@pulsebook.demo',
    username: 'bob_quant',
    role: 'TRADER',
    isSandbox: false,
  },
];

interface OpenMarketSeed {
  slug: string;
  title: string;
  description: string;
  category: string;
  daysFromNow: number;
  midCents: number;
  tradePrices: number[];
}

const OPEN_MARKETS: OpenMarketSeed[] = [
  {
    slug: 'open-weights-swe-bench-80-q4',
    title: 'Will an open-weights model surpass 80% on SWE-bench Verified before Q4?',
    description:
      'Resolves YES if an openly downloadable model weights release achieves >= 80.0% resolved rate on the official SWE-bench Verified leaderboard prior to Q4 close, verified by published evaluation logs.',
    category: 'Technology',
    daysFromNow: 45,
    midCents: 64,
    tradePrices: [52, 55, 58, 57, 61, 63, 62, 64],
  },
  {
    slug: 'fed-rate-cut-25bps-next-fomc',
    title: 'Will the Federal Reserve cut the target policy rate by >= 25 bps at the next FOMC meeting?',
    description:
      'Resolves YES if the official Federal Reserve FOMC statement lowers the upper bound of the federal funds target range by at least 25 basis points at the upcoming scheduled meeting.',
    category: 'Economics',
    daysFromNow: 21,
    midCents: 46,
    tradePrices: [51, 49, 48, 45, 47, 44, 46],
  },
  {
    slug: 'typescript-developer-survey-45pct',
    title: 'Will TypeScript exceed 45% adoption among professional developers in this year’s survey?',
    description:
      'Resolves YES if TypeScript is selected by strictly more than 45.0% of respondents in the Professional Developers segment of the annual Stack Overflow Developer Survey.',
    category: 'Open Source',
    daysFromNow: 60,
    midCents: 72,
    tradePrices: [65, 68, 70, 69, 71, 72],
  },
  {
    slug: 'starship-orbital-payload-and-catch',
    title: 'Will Starship deploy an orbital test payload and complete a booster tower catch on its next flight?',
    description:
      'Resolves YES if the integrated flight test achieves planned payload door deployment in orbit/suborbital trajectory AND successfully catches the Super Heavy booster on the launch tower chopsticks.',
    category: 'Science & Space',
    daysFromNow: 30,
    midCents: 58,
    tradePrices: [49, 53, 55, 54, 57, 58],
  },
];

async function createSeedMarket(
  pool: DbPool,
  params: {
    slug: string;
    title: string;
    description: string;
    category: string;
    creatorId: string;
    closesAtIso: string;
  },
): Promise<string> {
  const marketId = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO markets (
         id, slug, title, description, category, creator_id, status, closes_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7)`,
      [
        marketId,
        params.slug,
        params.title,
        params.description,
        params.category,
        params.creatorId,
        params.closesAtIso,
      ],
    );
    await createMarketEscrowAccount(client, marketId);
  });
  return marketId;
}

export async function seedDatabase(pool: DbPool): Promise<{ seeded: boolean }> {
  const lockClient = await pool.connect();

  try {
    await lockClient.query('SELECT pg_advisory_lock(hashtext($1))', [
      ADVISORY_LOCK_KEY,
    ]);

    const existingRes = await lockClient.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
       FROM users
       WHERE email = ANY($1::text[])`,
      [SEED_ACCOUNTS.map((a) => a.email)],
    );

    if (Number(existingRes.rows[0]?.cnt ?? 0) > 0) {
      return { seeded: false };
    }

    const userIds = new Map<string, string>();

    await withTransaction(pool, async (client) => {
      for (const spec of SEED_ACCOUNTS) {
        const userId = randomUUID();
        // Cryptographic non-static password per seeded user: sandbox login uses
        // POST /api/auth/sandbox-login when ENABLE_SANDBOX_AUTH=true.
        const randomPassword = randomBytes(24).toString('hex');
        const passwordHash = await hashPassword(randomPassword);

        await client.query(
          `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            userId,
            spec.email,
            spec.username,
            passwordHash,
            spec.role,
            spec.isSandbox,
          ],
        );

        await createUserAccountsAndGrant(client, userId, SIGNUP_GRANT_CENTS);
        userIds.set(spec.username, userId);
      }
    });

    const adminId = userIds.get('admin_demo')!;
    const moderatorId = userIds.get('moderator_demo')!;
    const traderId = userIds.get('trader_demo')!;
    const aliceId = userIds.get('alice_mm')!;
    const bobId = userIds.get('bob_quant')!;

    // 1–4. Seed 4 OPEN markets with realistic trade history & 5-level resting books
    for (const spec of OPEN_MARKETS) {
      const closesAtIso = new Date(
        Date.now() + spec.daysFromNow * 24 * 60 * 60 * 1000,
      ).toISOString();

      const marketId = await createSeedMarket(pool, {
        slug: spec.slug,
        title: spec.title,
        description: spec.description,
        category: spec.category,
        creatorId: adminId,
        closesAtIso,
      });

      // Execute trade sequence alternating MINT and secondary transfers
      for (let i = 0; i < spec.tradePrices.length; i += 1) {
        const yesPrice = spec.tradePrices[i]!;
        const noPrice = 100 - yesPrice;
        const qty = 20 + (i % 3) * 10;

        if (i % 2 === 0) {
          // Alice buys YES, Bob buys NO -> MINT
          await placeOrder(pool, {
            marketId,
            userId: aliceId,
            side: 'BUY',
            outcome: 'YES',
            orderType: 'LIMIT',
            priceCents: yesPrice,
            quantity: qty,
          });
          await placeOrder(pool, {
            marketId,
            userId: bobId,
            side: 'BUY',
            outcome: 'NO',
            orderType: 'LIMIT',
            priceCents: noPrice,
            quantity: qty,
          });
        } else {
          // Trader buys YES, Bob sells YES (or buys NO)
          await placeOrder(pool, {
            marketId,
            userId: traderId,
            side: 'BUY',
            outcome: 'YES',
            orderType: 'LIMIT',
            priceCents: yesPrice,
            quantity: qty,
          });
          await placeOrder(pool, {
            marketId,
            userId: bobId,
            side: 'BUY',
            outcome: 'NO',
            orderType: 'LIMIT',
            priceCents: noPrice,
            quantity: qty,
          });
        }
      }

      // Build 5-level non-crossing YES bid & ask ladder
      const bidOffsets = [-2, -4, -6, -8, -10];
      const askOffsets = [2, 4, 6, 8, 10];

      for (let lvl = 0; lvl < 5; lvl += 1) {
        const bidPrice = Math.max(2, spec.midCents + bidOffsets[lvl]!);
        const askPrice = Math.min(98, spec.midCents + askOffsets[lvl]!);
        const qty = 25 + lvl * 15;

        await placeOrder(pool, {
          marketId,
          userId: aliceId,
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: bidPrice,
          quantity: qty,
        });

        // Bob places complementary BUY NO @ (100 - askPrice) which rests as YES ASK @ askPrice
        await placeOrder(pool, {
          marketId,
          userId: bobId,
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 100 - askPrice,
          quantity: qty,
        });
      }
    }

    // 5. Seed PROPOSED_RESOLUTION market (active dispute window)
    const proposedMarketId = await createSeedMarket(pool, {
      slug: 'us-headline-cpi-below-2-8-pct',
      title: 'Will US headline CPI YoY print below 2.8% in the latest monthly BLS report?',
      description:
        'Resolves YES if the U.S. Bureau of Labor Statistics Consumer Price Index summary reports headline 12-month all-items inflation strictly below 2.8%.',
      category: 'Finance',
      creatorId: moderatorId,
      closesAtIso: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await placeOrder(pool, {
      marketId: proposedMarketId,
      userId: aliceId,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 62,
      quantity: 50,
    });
    await placeOrder(pool, {
      marketId: proposedMarketId,
      userId: bobId,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 38,
      quantity: 50,
    });
    await placeOrder(pool, {
      marketId: proposedMarketId,
      userId: traderId,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 58,
      quantity: 20,
    });

    await proposeResolution(pool, {
      marketId: proposedMarketId,
      actorId: moderatorId,
      outcome: 'YES',
      resolutionNotes:
        'BLS official release reported 2.6% YoY headline CPI, confirming resolution as YES. Open orders were automatically cancelled.',
      resolutionEvidenceUrl: 'https://www.bls.gov/cpi/',
    });

    // 6. Seed SETTLED market with completed settlement ledger entries
    const settledMarketId = await createSeedMarket(pool, {
      slug: 'postgresql-17-ga-release-q3',
      title: 'Will PostgreSQL 17 reach General Availability release before the end of Q3?',
      description:
        'Resolves YES upon the official PostgreSQL Global Development Group announcement of PostgreSQL 17.0 General Availability.',
      category: 'Open Source',
      creatorId: adminId,
      closesAtIso: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await placeOrder(pool, {
      marketId: settledMarketId,
      userId: traderId,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 74,
      quantity: 40,
    });
    await placeOrder(pool, {
      marketId: settledMarketId,
      userId: bobId,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 26,
      quantity: 40,
    });
    await placeOrder(pool, {
      marketId: settledMarketId,
      userId: aliceId,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 80,
      quantity: 30,
    });
    await placeOrder(pool, {
      marketId: settledMarketId,
      userId: bobId,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 20,
      quantity: 30,
    });

    await proposeResolution(pool, {
      marketId: settledMarketId,
      actorId: moderatorId,
      outcome: 'YES',
      resolutionNotes:
        'PostgreSQL Global Development Group announced PostgreSQL 17.0 GA ahead of Q3 close.',
      resolutionEvidenceUrl: 'https://www.postgresql.org/about/news/',
    });
    await resolveMarket(pool, {
      marketId: settledMarketId,
      actorId: adminId,
      outcome: 'YES',
      resolutionNotes:
        'Finalized YES settlement after verification of official PostgreSQL 17.0 release notes.',
      resolutionEvidenceUrl: 'https://www.postgresql.org/about/news/',
    });

    // Verify all system-wide double-entry invariants hold after seeding
    const invariants = await verifySystemInvariants(lockClient);
    if (!invariants.allInvariantsHold) {
      throw new Error(
        `Seeded database failed system invariant check: ${JSON.stringify(invariants)}`,
      );
    }

    return { seeded: true };
  } finally {
    await lockClient
      .query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
    lockClient.release();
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
      await runMigrations(pool);
      const res = await seedDatabase(pool);
      console.log(
        res.seeded
          ? '[db:seed] Seeded 5 accounts and 6 markets successfully'
          : '[db:seed] Demo accounts already exist; skipping seed',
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
    console.error('[db:seed] Failed:', err);
    process.exit(1);
  });
}
