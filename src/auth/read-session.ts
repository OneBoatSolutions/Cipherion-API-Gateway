import {
  createHmac,
  createSecretKey,
  type KeyObject,
  timingSafeEqual,
} from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { APIError } from 'better-auth/api';
import { auth } from '../auth.js';
import { databaseUnavailableReason } from '../lib/database-pool.js';
import type { AuthSession } from './auth.types.js';

// The session check of every signed-in request, on both ports. It answers the
// same as Better Auth's auth.api.getSession(), which runs a whole request
// pipeline (validation, plugin hooks, a response) and costs several times the
// CPU. The two parts that matter are the same: the token's signature, and the
// session read from Redis on every request (Postgres when Redis doesn't have
// it), so a revoked session stops working at once. Nothing is remembered here.
//
// It covers only the options src/auth.ts uses: no cookie cache, no session
// refresh, and the bearer plugin with requireSignature. A change to any of them
// changes this too; test/read-session.e2e-spec.ts compares both on every case.

const logger = new Logger('Session');

const BEARER_SCHEME = 'bearer ';
// A SHA-256 HMAC in base64, with its padding.
const SIGNATURE_LENGTH = 44;

let key: { secret: string; value: KeyObject } | undefined;
const keyFor = (secret: string): KeyObject => {
  if (key?.secret !== secret) {
    key = { secret, value: createSecretKey(Buffer.from(secret)) };
  }
  return key.value;
};

const decoded = (value: string): string => {
  if (!value.includes('%')) {
    return value;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// `<token>.<signature>`: the token when the signature is ours, otherwise null.
function verifiedToken(signed: string, secret: string): string | null {
  const dot = signed.lastIndexOf('.');
  if (dot < 1) {
    return null;
  }
  const token = signed.slice(0, dot);
  const signature = Buffer.from(signed.slice(dot + 1));
  const expected = Buffer.from(
    createHmac('sha256', keyFor(secret)).update(token).digest('base64'),
  );
  return signature.length === SIGNATURE_LENGTH &&
    timingSafeEqual(signature, expected)
    ? token
    : null;
}

// The first cookie with this name wins, as in Better Auth.
function cookieValue(header: string, name: string): string | null {
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals !== -1 && pair.slice(0, equals).trim() === name) {
      const value = pair.slice(equals + 1).trim();
      return decoded(value.startsWith('"') ? value.slice(1, -1) : value);
    }
  }
  return null;
}

// A bearer token with a valid signature wins over the cookie; any other
// Authorization header is ignored.
function sessionToken(
  headers: IncomingHttpHeaders,
  cookieName: string,
  secret: string,
): string | null {
  const { authorization, cookie } = headers;
  if (
    authorization?.slice(0, BEARER_SCHEME.length).toLowerCase() ===
    BEARER_SCHEME
  ) {
    const bearer = decoded(authorization.slice(BEARER_SCHEME.length).trim());
    const token = verifiedToken(bearer, secret);
    if (token) {
      return token;
    }
  }
  const signed = cookie ? cookieValue(cookie, cookieName) : null;
  return signed ? verifiedToken(signed, secret) : null;
}

// Null without a valid session. Fails closed: when the session can't be looked
// up it throws, a 503 APIError for Redis and the database's own error when
// that's unreachable (answered 503 by DatabaseUnavailableFilter).
export async function readSession(
  headers: IncomingHttpHeaders,
): Promise<AuthSession | null> {
  const { authCookies, internalAdapter, secret } = await auth.$context;
  const token = sessionToken(headers, authCookies.sessionToken.name, secret);
  if (!token) {
    return null;
  }
  try {
    const found = await internalAdapter.findSession(token);
    if (!found) {
      return null;
    }
    // Written so that a missing or invalid date is refused too.
    if (!(found.session.expiresAt.getTime() >= Date.now())) {
      await internalAdapter.deleteSession(token);
      return null;
    }
    return found;
  } catch (error) {
    if (error instanceof APIError || databaseUnavailableReason(error)) {
      throw error;
    }
    // Only the name: a database error's message can hold the token.
    logger.error(
      `Could not read a session: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
    throw new InternalServerErrorException();
  }
}
