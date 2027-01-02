import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../auth/decorators/public.decorator.js';
import { ADMIN_KEY_SCHEME } from './admin-key-scheme.js';
import { enforceLimit, RATE_LIMITS } from '../lib/rate-limit.js';
import { findAdminKey } from '../master/admin-keys.js';

declare module 'fastify' {
  interface FastifyRequest {
    // Set by AdminKeyGuard: the admin API key's id.
    adminKeyId?: string;
  }
}

const BEARER = /^Bearer (\S+)$/;

// For routes that take an admin API key instead of a session (master accounts
// create them; src/master/admin-keys.ts). A missing, wrong or revoked key
// answers 404, so the route isn't revealed. The key is never logged.
@Injectable()
export class AdminKeyGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const key = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (!key) {
      throw new NotFoundException();
    }
    let keyId: string | null;
    try {
      keyId = await findAdminKey(key);
    } catch {
      throw new ServiceUnavailableException(
        'Unavailable. Please try again shortly.',
      );
    }
    if (!keyId) {
      throw new NotFoundException();
    }
    await enforceLimit(
      `ratelimit:admin-key:${keyId}`,
      RATE_LIMITS.adminKeyRequestsPerMinute,
      60,
      http.getResponse<FastifyReply>(),
    );
    request.adminKeyId = keyId;
    return true;
  }
}

// No session: the key is the only credential.
export const AdminKeyOnly = () =>
  applyDecorators(
    Public(),
    UseGuards(AdminKeyGuard),
    ApiBearerAuth(ADMIN_KEY_SCHEME),
  );
