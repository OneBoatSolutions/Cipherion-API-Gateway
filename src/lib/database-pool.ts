// Pool size and connection wait for the two database pools (lib/prisma.ts and
// lib/cipseq-prisma.ts), and how a request that couldn't reach a database is
// told apart from any other error.
//
// The pools are created when their module is imported, before Nest validates
// the environment, so the values are checked here too; the Joi schema in
// src/config/env.schema.ts has the same bounds.

export const POOL_MAX_DEFAULT = 10;
export const POOL_MAX_LIMIT = 500;
export const POOL_WAIT_MS_DEFAULT = 2000;
export const POOL_WAIT_MS_MIN = 100;
export const POOL_WAIT_MS_MAX = 60_000;

export type PoolMaxVariable = 'DATABASE_POOL_MAX' | 'CIPSEQ_DATABASE_POOL_MAX';

const whole = (
  name: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return parsed;
};

// pg's `max` and `connectionTimeoutMillis`: how many connections the pool
// opens, and how long a query waits for one (a full pool, or a database that
// doesn't answer) before it fails instead of hanging the request.
export function poolLimits(
  maxVariable: PoolMaxVariable,
  env: NodeJS.ProcessEnv = process.env,
): { max: number; connectionTimeoutMillis: number } {
  return {
    max: whole(
      maxVariable,
      env[maxVariable],
      POOL_MAX_DEFAULT,
      1,
      POOL_MAX_LIMIT,
    ),
    connectionTimeoutMillis: whole(
      'DATABASE_POOL_WAIT_MS',
      env.DATABASE_POOL_WAIT_MS,
      POOL_WAIT_MS_DEFAULT,
      POOL_WAIT_MS_MIN,
      POOL_WAIT_MS_MAX,
    ),
  };
}

// pg-pool's own message when no connection came free (or none could be
// opened) within connectionTimeoutMillis.
export const POOL_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

const SOCKET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EPIPE',
]);

// Postgres: shutting down, starting up, or too many connections.
const POSTGRES_CODES = new Set(['57P01', '57P02', '57P03', '53300']);

// Prisma: can't reach the server, timed out, closed the connection, or no
// connection from the pool in time.
const PRISMA_CODES = new Set(['P1001', 'P1002', 'P1017', 'P2024']);

// A short reason when the error means a database couldn't be reached or the
// pool had no free connection; null for anything else. Only pg's and Prisma's
// fixed texts and codes are returned, never another error's message, which
// could hold query arguments.
export function databaseUnavailableReason(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const { code, message, cause } = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof message === 'string') {
      if (message === POOL_TIMEOUT_MESSAGE) {
        return POOL_TIMEOUT_MESSAGE;
      }
      if (message.startsWith('Connection terminated')) {
        return 'Connection terminated';
      }
    }
    if (typeof code === 'string') {
      if (SOCKET_CODES.has(code) || PRISMA_CODES.has(code)) {
        return code;
      }
      if (POSTGRES_CODES.has(code)) {
        return `Postgres ${code}`;
      }
    }
    current = cause;
  }
  return null;
}
