import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { UserRole } from '@pulsebook/shared';

export const SESSION_COOKIE_NAME = 'pulsebook_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const WS_TICKET_TTL_SECONDS = 30;

export interface SessionTokenPayload {
  typ: 'session';
  sub: string;
  role: UserRole;
  iat: number;
  exp: number;
}

export interface WsTicketPayload {
  typ: 'ws_ticket';
  sub: string;
  jti: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

function signHmac(signingInput: string, secret: string): string {
  return createHmac('sha256', secret).update(signingInput).digest('base64url');
}

function verifyJwtToken<T extends { exp: number }>(
  token: string,
  secret: string,
  expectedType: 'session' | 'ws_ticket',
): T | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const headerB64 = parts[0];
  const payloadB64 = parts[1];
  const sigB64 = parts[2];

  if (!headerB64 || !payloadB64 || !sigB64) {
    return null;
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = signHmac(signingInput, secret);

  const actualBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(headerB64)) as { alg?: string; typ?: string };
    if (header.alg !== 'HS256' || header.typ !== 'JWT') {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64)) as Record<string, unknown>;
    if (payload.typ !== expectedType) {
      return null;
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      return null;
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp <= nowSec) {
      return null;
    }

    return payload as unknown as T;
  } catch {
    return null;
  }
}

export function signSessionToken(
  userId: string,
  role: UserRole,
  secret: string,
  ttlSeconds: number = SESSION_TTL_SECONDS,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: SessionTokenPayload = {
    typ: 'session',
    sub: userId,
    role,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const sig = signHmac(`${header}.${payload}`, secret);
  return `${header}.${payload}.${sig}`;
}

export function verifySessionToken(
  token: string,
  secret: string,
): SessionTokenPayload | null {
  return verifyJwtToken<SessionTokenPayload>(token, secret, 'session');
}

export function signWsTicket(
  userId: string,
  secret: string,
  ttlSeconds: number = WS_TICKET_TTL_SECONDS,
): { ticket: string; expiresAt: string; jti: string } {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttlSeconds;
  const jti = randomUUID();
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: WsTicketPayload = {
    typ: 'ws_ticket',
    sub: userId,
    jti,
    iat: nowSec,
    exp: expSec,
  };
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const sig = signHmac(`${header}.${payload}`, secret);
  return {
    ticket: `${header}.${payload}.${sig}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
    jti,
  };
}

export function verifyWsTicket(
  ticket: string,
  secret: string,
): WsTicketPayload | null {
  const payload = verifyJwtToken<WsTicketPayload>(ticket, secret, 'ws_ticket');
  if (!payload || typeof payload.jti !== 'string' || payload.jti.length === 0) {
    return null;
  }
  return payload;
}

export function getSessionCookieOptions(isProduction: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isProduction,
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  };
}
