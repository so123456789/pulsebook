import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  updateUserRoleRequestSchema,
  uuidSchema,
  type AuditLogDto,
  type AuthUser,
  type UserRole,
} from '@pulsebook/shared';
import { z } from 'zod';
import type { createAuthHooks } from '../auth/middleware.js';
import { withTransaction, type DbPool } from '../db/pool.js';
import { verifySystemInvariants } from '../ledger/ledgerService.js';

export interface AdminRoutesDeps {
  pool: DbPool;
  authHooks: ReturnType<typeof createAuthHooks>;
}

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: AdminRoutesDeps,
): void {
  const { pool, authHooks } = deps;

  app.get(
    '/api/admin/audit',
    { preHandler: [authHooks.requireRole('ADMIN')] },
    async (request, reply) => {
      const parsed = auditQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid pagination query parameters',
            issues: parsed.error.issues,
          },
        });
      }

      const { limit, offset } = parsed.data;
      const client = await pool.connect();
      try {
        const invariants = await verifySystemInvariants(client);

        const logsRes = await client.query<{
          id: string;
          actor_id: string;
          actor_username: string;
          action: string;
          target_type: string;
          target_id: string;
          metadata: Record<string, unknown>;
          created_at: Date;
        }>(
          `SELECT
             al.id,
             al.actor_id,
             u.username AS actor_username,
             al.action,
             al.target_type,
             al.target_id,
             al.metadata,
             al.created_at
           FROM audit_logs al
           JOIN users u ON u.id = al.actor_id
           ORDER BY al.created_at DESC, al.id DESC
           LIMIT $1 OFFSET $2`,
          [limit, offset],
        );

        const auditLogs: AuditLogDto[] = logsRes.rows.map((r) => ({
          id: r.id,
          actorId: r.actor_id,
          actorUsername: r.actor_username,
          action: r.action,
          targetType: r.target_type,
          targetId: r.target_id,
          metadata: r.metadata ?? {},
          createdAt: r.created_at.toISOString(),
        }));

        const usersRes = await client.query<{
          id: string;
          email: string;
          username: string;
          role: UserRole;
          is_sandbox: boolean;
          created_at: Date;
        }>(
          `SELECT id, email, username, role, is_sandbox, created_at
           FROM users
           ORDER BY created_at ASC`,
        );

        const users: AuthUser[] = usersRes.rows.map((u) => ({
          id: u.id,
          email: u.email,
          username: u.username,
          role: u.role,
          isSandbox: u.is_sandbox,
          createdAt: u.created_at.toISOString(),
        }));

        return reply.code(200).send({
          invariants,
          auditLogs,
          users,
        });
      } finally {
        client.release();
      }
    },
  );

  app.patch(
    '/api/admin/users/:id/role',
    { preHandler: [authHooks.requireRole('ADMIN')] },
    async (request, reply) => {
      const params = request.params as { id?: string };
      const idParsed = uuidSchema.safeParse(params.id);
      if (!idParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'User ID must be a valid UUID',
          },
        });
      }

      const bodyParsed = updateUserRoleRequestSchema.safeParse(request.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid role payload',
            issues: bodyParsed.error.issues,
          },
        });
      }

      const targetUserId = idParsed.data;
      const nextRole = bodyParsed.data.role;
      const actorId = request.authUser!.id;

      const outcome = await withTransaction(pool, async (client) => {
        const userRes = await client.query<{
          id: string;
          email: string;
          username: string;
          role: UserRole;
          is_sandbox: boolean;
          created_at: Date;
        }>(
          `SELECT id, email, username, role, is_sandbox, created_at
           FROM users
           WHERE id = $1
           FOR UPDATE`,
          [targetUserId],
        );

        const target = userRes.rows[0];
        if (!target) {
          return { kind: 'not_found' as const };
        }

        if (target.role === 'ADMIN' && nextRole !== 'ADMIN') {
          const adminCountRes = await client.query<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM users WHERE role = 'ADMIN'`,
          );
          const adminCount = Number(adminCountRes.rows[0]?.cnt ?? 0);
          if (adminCount <= 1) {
            return {
              kind: 'last_admin' as const,
              isSelf: target.id === actorId,
            };
          }
        }

        const updatedRes = await client.query<{
          id: string;
          email: string;
          username: string;
          role: UserRole;
          is_sandbox: boolean;
          created_at: Date;
        }>(
          `UPDATE users
           SET role = $2
           WHERE id = $1
           RETURNING id, email, username, role, is_sandbox, created_at`,
          [targetUserId, nextRole],
        );

        await client.query(
          `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata)
           VALUES ($1, $2, 'UPDATE_USER_ROLE', 'USER', $3, $4::jsonb)`,
          [
            randomUUID(),
            actorId,
            targetUserId,
            JSON.stringify({
              previousRole: target.role,
              nextRole,
            }),
          ],
        );

        const u = updatedRes.rows[0]!;
        const user: AuthUser = {
          id: u.id,
          email: u.email,
          username: u.username,
          role: u.role,
          isSandbox: u.is_sandbox,
          createdAt: u.created_at.toISOString(),
        };

        return { kind: 'ok' as const, user };
      });

      if (outcome.kind === 'not_found') {
        return reply.code(404).send({
          error: {
            code: 'USER_NOT_FOUND',
            message: 'User not found',
          },
        });
      }

      if (outcome.kind === 'last_admin') {
        return reply.code(409).send({
          error: {
            code: 'LAST_ADMIN_PROTECTED',
            message: outcome.isSelf
              ? 'Cannot self-demote the last remaining Admin account'
              : 'Cannot demote the last remaining Admin account',
          },
        });
      }

      return reply.code(200).send({ user: outcome.user });
    },
  );
}
