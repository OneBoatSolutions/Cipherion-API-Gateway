import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { databaseUnavailableReason } from './database-pool.js';

const logger = new Logger('DatabaseUnavailable');

export const UNAVAILABLE_MESSAGE = 'Unavailable. Please try again shortly.';
export const UNAVAILABLE_RETRY_AFTER_SECONDS = 2;

// At most one line per window, with how many more were answered meanwhile, so
// a flood that fills the pool doesn't print a line (or a stack trace) per
// request.
export const LOG_WINDOW_MS = 10_000;
let windowStartedAt = Number.NEGATIVE_INFINITY;
let answeredSinceLine = 0;

function note(reason: string, now = Date.now()): void {
  if (now - windowStartedAt < LOG_WINDOW_MS) {
    answeredSinceLine += 1;
    return;
  }
  const more =
    answeredSinceLine > 0
      ? ` (${answeredSinceLine} more answered 503 since the last line)`
      : '';
  windowStartedAt = now;
  answeredSinceLine = 0;
  logger.warn(
    `A request answered 503: a database is busy or unreachable: ${reason}${more}`,
  );
}

// For tests.
export function resetUnavailableLog(): void {
  windowStartedAt = Number.NEGATIVE_INFINITY;
  answeredSinceLine = 0;
}

// Answers 503 with Retry-After when the error means a database couldn't be
// reached or its pool had no free connection (src/lib/database-pool.ts), and
// returns true; returns false for anything else. Shared by both ports.
export function answerDatabaseUnavailable(
  exception: unknown,
  host: ArgumentsHost,
): boolean {
  if (host.getType() !== 'http' || exception instanceof HttpException) {
    return false;
  }
  const reason = databaseUnavailableReason(exception);
  if (!reason) {
    return false;
  }
  note(reason);
  const reply = host.switchToHttp().getResponse<FastifyReply>();
  void reply
    .status(503)
    .header('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS))
    .send({ statusCode: 503, message: UNAVAILABLE_MESSAGE });
  return true;
}

// The main app's filter (src/app.setup.ts). Everything else goes to Nest's
// default handling, unchanged.
@Catch()
export class DatabaseUnavailableFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    if (!answerDatabaseUnavailable(exception, host)) {
      super.catch(exception, host);
    }
  }
}
