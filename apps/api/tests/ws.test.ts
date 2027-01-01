import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SIGNUP_GRANT_CENTS, type UserRole, type WsServerMessage } from '@pulsebook/shared';
import WebSocket from 'ws';
import { signSessionToken } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { withTransaction } from '../src/db/pool.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
} from '../src/ledger/ledgerService.js';
import { createApp } from '../src/server.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

const TEST_SESSION_SECRET = 'test-ws-secret-at-least-32-characters-long!!';

interface ManagedWsClient {
  ws: WebSocket;
  messages: WsServerMessage[];
  waitFor: <T extends WsServerMessage['type']>(
    type: T,
    predicate?: (msg: Extract<WsServerMessage, { type: T }>) => boolean,
    timeoutMs?: number,
  ) => Promise<Extract<WsServerMessage, { type: T }>>;
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function connectWsClient(
  wsUrl: string,
  origin: string | undefined = 'http://localhost:3000',
): Promise<ManagedWsClient> {
  const ws = new WebSocket(
    wsUrl,
    origin !== undefined ? { headers: { Origin: origin } } : undefined,
  );
  const messages: WsServerMessage[] = [];
  const waiters: Array<{
    check: (msg: WsServerMessage) => boolean;
    resolve: (msg: WsServerMessage) => void;
  }> = [];

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (waiter.check(msg)) {
        waiters.splice(i, 1);
        waiter.resolve(msg);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
      cleanup();
      reject(new Error(`Unexpected HTTP response during WS upgrade: ${res.statusCode}`));
    };
    const cleanup = () => {
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('unexpected-response', onUnexpected);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('unexpected-response', onUnexpected);
  });

  const waitFor = <T extends WsServerMessage['type']>(
    type: T,
    predicate?: (msg: Extract<WsServerMessage, { type: T }>) => boolean,
    timeoutMs = 5000,
  ): Promise<Extract<WsServerMessage, { type: T }>> => {
    const matches = (msg: WsServerMessage): msg is Extract<WsServerMessage, { type: T }> => {
      if (msg.type !== type) {
        return false;
      }
      return predicate ? predicate(msg as Extract<WsServerMessage, { type: T }>) : true;
    };

    const existing = messages.find(matches);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WS message type="${type}"`));
      }, timeoutMs);

      const wrappedResolve = (msg: WsServerMessage) => {
        clearTimeout(timer);
        resolve(msg as Extract<WsServerMessage, { type: T }>);
      };

      waiters.push({
        check: matches,
        resolve: wrappedResolve,
      });
    });
  };

  const sendJson = (payload: Record<string, unknown>) => {
    ws.send(JSON.stringify(payload));
  };

  const close = async () => {
    if (ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  };

  return { ws, messages, waitFor, sendJson, close };
}

describe('M2 WebSocket Live Updates, Ticket Auth, Replay Protection & CSWSH', () => {
  let ctx: TestDbContext;
  let config: AppConfig;

  beforeAll(async () => {
    ctx = await createTestDb();
    config = loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: TEST_SESSION_SECRET,
      FRONTEND_ORIGIN: 'http://localhost:3000',
      ENABLE_SANDBOX_AUTH: 'true',
      AUTO_SEED_ON_BOOT: 'false',
    });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function startServer() {
    const { app } = await createApp({ pool: ctx.pool, config });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws`;
    return { app, baseUrl, wsUrl };
  }

  async function createUser(
    username: string,
    role: UserRole = 'TRADER',
  ): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
         VALUES ($1, $2, $3, 'scrypt$16384$8$1$salt$hash', $4, false)`,
        [id, `${username}@pulsebook.test`, username, role],
      );
      await createUserAccountsAndGrant(client, id, SIGNUP_GRANT_CENTS);
    });
    const token = signSessionToken(id, role, TEST_SESSION_SECRET);
    return { id, token };
  }

  async function createOpenMarket(creatorId: string): Promise<string> {
    const marketId = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
         VALUES ($1, $2, 'WS Live Market', 'Market for WebSocket broadcast testing.', 'Technology', $3, 'OPEN', NOW() + INTERVAL '7 days')`,
        [marketId, `ws-${marketId.slice(0, 8)}`, creatorId],
      );
      await createMarketEscrowAccount(client, marketId);
    });
    return marketId;
  }

  async function fetchWsTicket(baseUrl: string, token: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ticket: string; expiresAt: string };
    expect(typeof body.ticket).toBe('string');
    return body.ticket;
  }

  it('streams orderbook:snapshot, trade:executed, and market:status to unauthenticated channel subscribers and isolates portfolio:updated to authenticated user sockets', async () => {
    const { app, baseUrl, wsUrl } = await startServer();
    const clientsToClose: ManagedWsClient[] = [];

    try {
      const alice = await createUser('ws_alice', 'TRADER');
      const bob = await createUser('ws_bob', 'TRADER');
      const moderator = await createUser('ws_mod', 'MODERATOR');
      const marketId = await createOpenMarket(alice.id);

      // Connect unauthenticated client subscribed to global + market:<uuid>
      const publicClient = await connectWsClient(wsUrl);
      clientsToClose.push(publicClient);
      publicClient.sendJson({ type: 'subscribe', channel: 'global' });
      publicClient.sendJson({ type: 'subscribe', channel: `market:${marketId}` });

      // Connect authenticated Alice & Bob sockets using POST /api/auth/ws-ticket
      const aliceTicket = await fetchWsTicket(baseUrl, alice.token);
      const bobTicket = await fetchWsTicket(baseUrl, bob.token);

      const aliceClient = await connectWsClient(wsUrl);
      const bobClient = await connectWsClient(wsUrl);
      clientsToClose.push(aliceClient, bobClient);

      aliceClient.sendJson({ type: 'auth', ticket: aliceTicket });
      bobClient.sendJson({ type: 'auth', ticket: bobTicket });

      const aliceAuthOk = await aliceClient.waitFor('auth:ok');
      expect(aliceAuthOk.userId).toBe(alice.id);

      const bobAuthOk = await bobClient.waitFor('auth:ok');
      expect(bobAuthOk.userId).toBe(bob.id);

      // Verify ping/pong
      publicClient.sendJson({ type: 'ping' });
      await publicClient.waitFor('pong');

      // 1. Alice places a resting BUY YES @ 60c x 10 -> publicClient sees orderbook:snapshot, ONLY Alice sees portfolio:updated
      const aliceOrderRes = await fetch(`${baseUrl}/api/markets/${marketId}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.token}`,
        },
        body: JSON.stringify({
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 60,
          quantity: 10,
        }),
      });
      expect(aliceOrderRes.status).toBe(201);

      const snapshot1 = await publicClient.waitFor(
        'orderbook:snapshot',
        (m) => m.marketId === marketId && m.bestBidCents === 60,
      );
      expect(snapshot1.yesBids[0]).toMatchObject({ priceCents: 60, totalQuantity: 10 });

      const alicePortfolio1 = await aliceClient.waitFor(
        'portfolio:updated',
        (m) => m.userId === alice.id && m.heldBalanceCents === 600,
      );
      expect(alicePortfolio1.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 600);

      // Brief tick to verify neither publicClient nor bobClient received Alice's private portfolio:updated
      await new Promise((r) => setTimeout(r, 80));
      expect(publicClient.messages.some((m) => m.type === 'portfolio:updated')).toBe(false);
      expect(bobClient.messages.some((m) => m.type === 'portfolio:updated')).toBe(false);

      // 2. Bob crosses with BUY NO @ 40c x 10 -> MINT trade:executed + orderbook:snapshot + both receive own portfolio:updated
      const bobOrderRes = await fetch(`${baseUrl}/api/markets/${marketId}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bob.token}`,
        },
        body: JSON.stringify({
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 40,
          quantity: 10,
        }),
      });
      expect(bobOrderRes.status).toBe(201);

      const tradeMsg = await publicClient.waitFor(
        'trade:executed',
        (m) => m.marketId === marketId,
      );
      expect(tradeMsg.trade.priceCents).toBe(60);
      expect(tradeMsg.trade.quantity).toBe(10);
      expect(tradeMsg.trade.tradeType).toBe('MINT');

      const snapshotAfterTrade = await publicClient.waitFor(
        'orderbook:snapshot',
        (m) => m.marketId === marketId && m.lastPriceCents === 60 && m.bestBidCents === null,
      );
      expect(snapshotAfterTrade.yesBids).toHaveLength(0);

      const alicePortfolio2 = await aliceClient.waitFor(
        'portfolio:updated',
        (m) => m.userId === alice.id && m.heldBalanceCents === 0,
      );
      expect(alicePortfolio2.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 600);

      const bobPortfolio1 = await bobClient.waitFor(
        'portfolio:updated',
        (m) => m.userId === bob.id && m.availableBalanceCents === SIGNUP_GRANT_CENTS - 400,
      );
      expect(bobPortfolio1.heldBalanceCents).toBe(0);

      // Ensure strict user isolation: Alice never received Bob's userId in portfolio:updated and vice versa
      expect(
        aliceClient.messages.some(
          (m) => m.type === 'portfolio:updated' && m.userId !== alice.id,
        ),
      ).toBe(false);
      expect(
        bobClient.messages.some(
          (m) => m.type === 'portfolio:updated' && m.userId !== bob.id,
        ),
      ).toBe(false);
      expect(publicClient.messages.some((m) => m.type === 'portfolio:updated')).toBe(false);

      // 3. Moderator proposes and finalizes resolution -> publicClient receives market:status transitions
      const proposeRes = await fetch(
        `${baseUrl}/api/markets/${marketId}/propose-resolution`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${moderator.token}`,
          },
          body: JSON.stringify({
            outcome: 'YES',
            resolutionNotes: 'Verified YES via WS test.',
          }),
        },
      );
      expect(proposeRes.status).toBe(200);

      const proposedStatusMsg = await publicClient.waitFor(
        'market:status',
        (m) => m.marketId === marketId && m.status === 'PROPOSED_RESOLUTION',
      );
      expect(proposedStatusMsg.proposedOutcome).toBe('YES');
      expect(proposedStatusMsg.resolvedOutcome).toBeNull();

      const resolveRes = await fetch(`${baseUrl}/api/markets/${marketId}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${moderator.token}`,
        },
        body: JSON.stringify({ outcome: 'YES' }),
      });
      expect(resolveRes.status).toBe(200);

      const settledStatusMsg = await publicClient.waitFor(
        'market:status',
        (m) => m.marketId === marketId && m.status === 'SETTLED',
      );
      expect(settledStatusMsg.resolvedOutcome).toBe('YES');

      // Alice receives settlement payout (+1000c) on her portfolio:updated stream
      const aliceSettledPortfolio = await aliceClient.waitFor(
        'portfolio:updated',
        (m) =>
          m.userId === alice.id &&
          m.availableBalanceCents === SIGNUP_GRANT_CENTS - 600 + 1000,
      );
      expect(aliceSettledPortfolio.heldBalanceCents).toBe(0);
    } finally {
      await Promise.all(clientsToClose.map((c) => c.close()));
      await app.close();
    }
  });

  it('enforces single-use ws-ticket replay protection and rejects disallowed CSWSH Origins', async () => {
    const { app, baseUrl, wsUrl } = await startServer();
    const clientsToClose: ManagedWsClient[] = [];

    try {
      const user = await createUser('ws_replay_user', 'TRADER');
      const ticket = await fetchWsTicket(baseUrl, user.token);

      // First connection consumes the ticket
      const client1 = await connectWsClient(wsUrl);
      clientsToClose.push(client1);
      client1.sendJson({ type: 'auth', ticket });
      const authOk = await client1.waitFor('auth:ok');
      expect(authOk.userId).toBe(user.id);

      // Replaying the exact same ticket on a second WS connection must be rejected with UNAUTHORIZED
      const client2 = await connectWsClient(wsUrl);
      clientsToClose.push(client2);
      client2.sendJson({ type: 'auth', ticket });
      const replayError = await client2.waitFor('error');
      expect(replayError.code).toBe('UNAUTHORIZED');

      // CSWSH protection: WS upgrade with disallowed Origin is rejected (403)
      await expect(
        connectWsClient(wsUrl, 'https://evil.example'),
      ).rejects.toThrow(/403/);
    } finally {
      await Promise.all(clientsToClose.map((c) => c.close()));
      await app.close();
    }
  });
});
