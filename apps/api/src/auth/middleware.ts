import '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser, UserRole } from '@pulsebook/shared';
import type { DbPool } from '../db/pool.js';
import { SESSION_COOKIE_NAME, verifySessionToken } from './session.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser | null;
  }
}

function extractTokenFromRequest(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }

  return null;
}

export function createAuthHooks(pool: DbPool, sessionSecret: string) {
  async function attachAuth(request: FastifyRequest): Promise<void> {
    request.authUser = null;
    const token = extractTokenFromRequest(request);
    if (!token) {
      return;
    }

    const payload = verifySessionToken(token, sessionSecret);
    if (!payload) {
      return;
    }

    const res = await pool.query<{
      id: string;
      email: string;
      username: string;
      role: UserRole;
      is_sandbox: boolean;
      created_at: Date;
    }>(
      `SELECT id, email, username, role, is_sandbox, created_at
       FROM users
       WHERE id = $1`,
      [payload.sub],
    );

    const row = res.rows[0];
    if (!row) {
      return;
    }

    request.authUser = {
      id: row.id,
      email: row.email,
      username: row.username,
      role: row.role,
      isSandbox: row.is_sandbox,
      createdAt: row.created_at.toISOString(),
    };
  }

  async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!request.authUser) {
      await reply.code(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        },
      });
      return;
    }
  }

  function requireRole(...allowedRoles: UserRole[]) {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!request.authUser) {
        await reply.code(401).send({
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
          },
        });
        return;
      }

      if (!allowedRoles.includes(request.authUser.role)) {
        await reply.code(403).send({
          error: {
            code: 'FORBIDDEN',
            message: `Requires one of roles: ${allowedRoles.join(', ')}`,
          },
        });
        return;
      }
    };
  }

  return {
    attachAuth,
    requireAuth,
    requireRole,
  };
}
