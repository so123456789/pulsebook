import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  wsClientMessageSchema,
  type MarketOutcome,
  type MarketStatus,
  type OrderBook,
  type TradeDto,
  type WsServerMessage,
} from '@pulsebook/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyWsTicket } from '../auth/session.js';
import { isOriginAllowed } from '../utils/origins.js';

interface SocketState {
  ws: WebSocket;
  userId: string | null;
  channels: Set<string>;
  isAlive: boolean;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
const JTI_PURGE_INTERVAL_MS = 30_000;
const MAX_USED_JTIS = 50_000;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024;

export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly sessionSecret: string;
  private readonly allowedOrigins: readonly string[];
  private readonly sockets = new Map<WebSocket, SocketState>();
  private readonly channelSubscribers = new Map<string, Set<WebSocket>>();
  private readonly userSockets = new Map<string, Set<WebSocket>>();
  private readonly usedJtis = new Map<string, number>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly jtiPurgeTimer: NodeJS.Timeout;
  private readonly upgradeHandler: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
  private readonly httpServer: HttpServer;
  private closed = false;

  constructor(
    httpServer: HttpServer,
    options: { sessionSecret: string; allowedOrigins: readonly string[] },
  ) {
    this.httpServer = httpServer;
    this.sessionSecret = options.sessionSecret;
    this.allowedOrigins = options.allowedOrigins;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    });

    this.wss.on('connection', (ws) => this.handleConnection(ws));

    this.upgradeHandler = (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    };
    this.httpServer.on('upgrade', this.upgradeHandler);

    this.heartbeatTimer = setInterval(() => {
      for (const [ws, state] of this.sockets.entries()) {
        if (!state.isAlive) {
          this.cleanupSocket(ws);
          ws.terminate();
          continue;
        }
        state.isAlive = false;
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();

    this.jtiPurgeTimer = setInterval(() => {
      this.purgeExpiredJtis();
    }, JTI_PURGE_INTERVAL_MS);
    this.jtiPurgeTimer.unref();
  }

  private purgeExpiredJtis(nowMs = Date.now()): void {
    for (const [jti, expMs] of this.usedJtis.entries()) {
      if (expMs <= nowMs) {
        this.usedJtis.delete(jti);
      }
    }
    if (this.usedJtis.size > MAX_USED_JTIS) {
      const overflow = this.usedJtis.size - MAX_USED_JTIS;
      let removed = 0;
      for (const key of this.usedJtis.keys()) {
        this.usedJtis.delete(key);
        removed += 1;
        if (removed >= overflow) {
          break;
        }
      }
    }
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      socket.destroy();
      return;
    }

    let pathname = '/';
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      pathname = url.pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const originHeader = request.headers.origin;
    if (originHeader !== undefined && !isOriginAllowed(originHeader, this.allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
  }

  private handleConnection(ws: WebSocket): void {
    const state: SocketState = {
      ws,
      userId: null,
      channels: new Set(),
      isAlive: true,
    };
    this.sockets.set(ws, state);

    ws.on('pong', () => {
      const current = this.sockets.get(ws);
      if (current) {
        current.isAlive = true;
      }
    });

    ws.on('message', (data) => {
      this.handleMessage(ws, data);
    });

    ws.on('close', () => {
      this.cleanupSocket(ws);
    });

    ws.on('error', () => {
      this.cleanupSocket(ws);
    });
  }

  private handleMessage(ws: WebSocket, raw: WebSocket.RawData): void {
    const state = this.sockets.get(ws);
    if (!state) {
      return;
    }

    let parsedJson: unknown;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      parsedJson = JSON.parse(text);
    } catch {
      this.send(ws, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket message must be valid JSON',
      });
      return;
    }

    const parsed = wsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.send(ws, {
        type: 'error',
        code: 'VALIDATION_ERROR',
        message: 'Invalid WebSocket message format',
      });
      return;
    }

    const msg = parsed.data;
    switch (msg.type) {
      case 'ping': {
        this.send(ws, { type: 'pong' });
        return;
      }
      case 'auth': {
        const nowMs = Date.now();
        this.purgeExpiredJtis(nowMs);
        const payload = verifyWsTicket(msg.ticket, this.sessionSecret);
        if (!payload || this.usedJtis.has(payload.jti)) {
          this.send(ws, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'Invalid, expired, or already used WebSocket ticket',
          });
          return;
        }

        this.usedJtis.set(payload.jti, payload.exp * 1000);

        if (state.userId && state.userId !== payload.sub) {
          const prevSet = this.userSockets.get(state.userId);
          prevSet?.delete(ws);
          if (prevSet && prevSet.size === 0) {
            this.userSockets.delete(state.userId);
          }
        }

        state.userId = payload.sub;
        let userSet = this.userSockets.get(payload.sub);
        if (!userSet) {
          userSet = new Set();
          this.userSockets.set(payload.sub, userSet);
        }
        userSet.add(ws);

        this.send(ws, {
          type: 'auth:ok',
          userId: payload.sub,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      case 'subscribe': {
        state.channels.add(msg.channel);
        let subs = this.channelSubscribers.get(msg.channel);
        if (!subs) {
          subs = new Set();
          this.channelSubscribers.set(msg.channel, subs);
        }
        subs.add(ws);
        return;
      }
      case 'unsubscribe': {
        state.channels.delete(msg.channel);
        const subs = this.channelSubscribers.get(msg.channel);
        subs?.delete(ws);
        if (subs && subs.size === 0) {
          this.channelSubscribers.delete(msg.channel);
        }
        return;
      }
    }
  }

  private cleanupSocket(ws: WebSocket): void {
    const state = this.sockets.get(ws);
    if (!state) {
      return;
    }

    for (const channel of state.channels) {
      const subs = this.channelSubscribers.get(channel);
      subs?.delete(ws);
      if (subs && subs.size === 0) {
        this.channelSubscribers.delete(channel);
      }
    }

    if (state.userId) {
      const uSet = this.userSockets.get(state.userId);
      uSet?.delete(ws);
      if (uSet && uSet.size === 0) {
        this.userSockets.delete(state.userId);
      }
    }

    this.sockets.delete(ws);
  }

  private send(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private broadcastToChannels(channels: string[], message: WsServerMessage): void {
    const recipients = new Set<WebSocket>();
    for (const ch of channels) {
      const subs = this.channelSubscribers.get(ch);
      if (subs) {
        for (const ws of subs) {
          recipients.add(ws);
        }
      }
    }

    if (recipients.size === 0) {
      return;
    }

    const encoded = JSON.stringify(message);
    for (const ws of recipients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoded);
      }
    }
  }

  broadcastOrderbookSnapshot(
    marketId: string,
    orderBook: OrderBook,
    lastPriceCents: number | null,
  ): void {
    this.broadcastToChannels([`market:${marketId}`], {
      type: 'orderbook:snapshot',
      marketId,
      yesBids: orderBook.yesBids,
      yesAsks: orderBook.yesAsks,
      bestBidCents: orderBook.bestYesBidCents,
      bestAskCents: orderBook.bestYesAskCents,
      lastPriceCents,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastTradeExecuted(marketId: string, trade: TradeDto): void {
    this.broadcastToChannels([`market:${marketId}`, 'global'], {
      type: 'trade:executed',
      marketId,
      trade: {
        id: trade.id,
        priceCents: trade.canonicalPrice,
        quantity: trade.quantity,
        tradeType: trade.tradeType,
        createdAt: trade.createdAt,
      },
    });
  }

  broadcastMarketStatus(
    marketId: string,
    status: MarketStatus,
    proposedOutcome: MarketOutcome | null,
    resolvedOutcome: MarketOutcome | null,
  ): void {
    this.broadcastToChannels([`market:${marketId}`, 'global'], {
      type: 'market:status',
      marketId,
      status,
      proposedOutcome,
      resolvedOutcome,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastPortfolioUpdated(
    userId: string,
    availableBalanceCents: number,
    heldBalanceCents: number,
  ): void {
    const sockets = this.userSockets.get(userId);
    if (!sockets || sockets.size === 0) {
      return;
    }

    const encoded = JSON.stringify({
      type: 'portfolio:updated',
      userId,
      availableBalanceCents,
      heldBalanceCents,
      timestamp: new Date().toISOString(),
    } satisfies WsServerMessage);

    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encoded);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.jtiPurgeTimer);
    this.httpServer.off('upgrade', this.upgradeHandler);

    for (const ws of this.sockets.keys()) {
      try {
        ws.terminate();
      } catch {
        // Ignore close errors
      }
    }
    this.sockets.clear();
    this.channelSubscribers.clear();
    this.userSockets.clear();
    this.usedJtis.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
