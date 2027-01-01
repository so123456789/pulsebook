import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthHooks } from './auth/middleware.js';
import type { AppConfig } from './config.js';
import type { DbPool } from './db/pool.js';
import { MatchingEngineError } from './matching/matchingEngine.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLeaderboardRoutes } from './routes/leaderboard.js';
import { registerMarketsRoutes } from './routes/markets.js';
import { registerOrdersRoutes } from './routes/orders.js';
import { registerPortfolioRoutes } from './routes/portfolio.js';
import { isOriginAllowed, parseAllowedOrigins } from './utils/origins.js';
import { WsHub } from './ws/wsHub.js';

export interface CreateAppOptions {
  pool: DbPool;
  config: AppConfig;
}

export interface CreatedApp {
  app: FastifyInstance;
  wsHub: WsHub;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function createApp(options: CreateAppOptions): Promise<CreatedApp> {
  const { pool, config } = options;
  const allowedOrigins = parseAllowedOrigins(config.FRONTEND_ORIGIN);

  const app = Fastify({
    trustProxy: true,
    bodyLimit: 1_048_576,
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            level: config.NODE_ENV === 'production' ? 'info' : 'debug',
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'res.headers["set-cookie"]',
                '*.password',
                '*.passwordHash',
                '*.token',
                '*.ticket',
              ],
              censor: '[REDACTED]',
            },
          },
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      callback(null, isOriginAllowed(origin, allowedOrigins));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  await app.register(cookie);

  if (config.NODE_ENV !== 'test') {
    await app.register(rateLimit, {
      global: true,
      max: config.RATE_LIMIT_MAX,
      timeWindow: '1 minute',
      errorResponseBuilder: (_req, context) => ({
        error: {
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)} seconds.`,
        },
      }),
    });
  }

  const authHooks = createAuthHooks(pool, config.SESSION_SECRET);

  // CSRF check for cookie-authenticated mutating requests
  app.addHook('onRequest', async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method)) {
      return;
    }

    const authHeader = request.headers.authorization;
    if (typeof authHeader === 'string' && /^Bearer\s+.+/i.test(authHeader.trim())) {
      return;
    }

    const originHeader = request.headers.origin;
    const refererHeader = request.headers.referer;

    if (originHeader !== undefined) {
      if (!isOriginAllowed(originHeader, allowedOrigins)) {
        return reply.code(403).send({
          error: {
            code: 'CSRF_ORIGIN_MISMATCH',
            message: 'Cross-origin mutating request rejected',
          },
        });
      }
      return;
    }

    if (refererHeader !== undefined && !isOriginAllowed(refererHeader, allowedOrigins)) {
      return reply.code(403).send({
        error: {
          code: 'CSRF_ORIGIN_MISMATCH',
          message: 'Cross-origin referer on mutating request rejected',
        },
      });
    }
  });

  app.addHook('onRequest', authHooks.attachAuth);

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof MatchingEngineError) {
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
        },
      });
    }

    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
      return reply.code(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? 'BAD_REQUEST',
          message:
            fastifyErr.statusCode === 400
              ? fastifyErr.message ?? 'Bad request'
              : 'Request could not be processed',
        },
      });
    }

    request.log.error(
      { errName: err instanceof Error ? err.name : 'UnknownError' },
      'Unhandled API error',
    );

    return reply.code(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal error occurred',
      },
    });
  });

  const wsHub = new WsHub(app.server, {
    sessionSecret: config.SESSION_SECRET,
    allowedOrigins,
  });

  app.addHook('onClose', async () => {
    await wsHub.close();
  });

  registerHealthRoutes(app, pool);
  registerAuthRoutes(app, { pool, config, authHooks });
  registerMarketsRoutes(app, { pool, authHooks, wsHub });
  registerOrdersRoutes(app, { pool, authHooks, wsHub });
  registerPortfolioRoutes(app, { pool, authHooks });
  registerLeaderboardRoutes(app, pool);
  registerAdminRoutes(app, { pool, authHooks });

  return { app, wsHub };
}
