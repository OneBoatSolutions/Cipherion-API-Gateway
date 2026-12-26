import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { answerDatabaseUnavailable } from '../lib/database-unavailable.filter.js';

// The engine waits for Retry-After on 429 and 503. A full pool or an
// unreachable database answers 503 with Retry-After, like the main app
// (src/lib/database-unavailable.filter.ts); anything else that isn't an
// HttpException still goes to Nest's default handling.
@Catch()
export class EngineExceptionFilter extends BaseExceptionFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    if (!(error instanceof HttpException)) {
      if (!answerDatabaseUnavailable(error, host)) {
        super.catch(error, host);
      }
      return;
    }
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const status = error.getStatus();
    const body = error.getResponse();
    if (typeof body === 'object' && 'retryAfter' in body) {
      void reply.header('Retry-After', String(body.retryAfter));
    }
    void reply
      .status(status)
      .send(
        typeof body === 'string' ? { statusCode: status, message: body } : body,
      );
  }
}
