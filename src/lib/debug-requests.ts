import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RequestListener } from './request-stats.js';

// Debug mode: while it's on, every request on both listeners is printed on the
// gateway's terminal, one line each, after the answer is sent. A master
// account (or an admin API key) turns it on for a limited time through
// src/master/debug-mode.ts, which keeps the switch in Redis and sets the state
// held here. No Redis import here: app.setup.ts loads this file.
//
// A line holds the method, the path without its query string, the status, the
// time taken and who asked (user, device or admin key id). Never a body, a
// header, a cookie, a token or an email: a path parameter that could hold one
// is printed as its name, and so is any value that isn't a plain id.

export interface DebugWindow {
  // Epoch milliseconds.
  until: number;
  enabledByUserId: string;
  // Set when it was turned on with an admin API key.
  keyId?: string;
}

let current: DebugWindow | null = null;

const logger = new Logger('Debug');

export const debugWindow = (): DebugWindow | null => current;

export function setDebugWindow(window: DebugWindow | null): void {
  current = window;
}

export const debugOn = (now = Date.now()): boolean =>
  current !== null && current.until > now;

// Printed as `:name`, whatever the value.
const HIDDEN_PARAMS = new Set(['email', 'token', 'code']);
const PLAIN_VALUE = /^[A-Za-z0-9._~-]{1,100}$/;
// Better Auth's wildcard: its own paths have no ids in them.
const PLAIN_PATH = /^\/[a-z0-9/-]{1,120}$/;

export function debugPath(
  request: Pick<FastifyRequest, 'url' | 'routeOptions' | 'params'>,
  status: number,
): string {
  const template = request.routeOptions.url;
  if (!template) {
    // Scanners: their paths are never printed.
    return '(unmatched)';
  }
  if (template.endsWith('/*')) {
    const path = request.url.split('?')[0];
    return status !== 404 && PLAIN_PATH.test(path) ? path : template;
  }
  const params = (request.params ?? {}) as Record<string, unknown>;
  return template.replace(/:([A-Za-z0-9_]+)/g, (name, key: string) => {
    const value = params[key];
    return !HIDDEN_PARAMS.has(key) &&
      typeof value === 'string' &&
      PLAIN_VALUE.test(value)
      ? value
      : name;
  });
}

export function debugCaller(
  request: Pick<FastifyRequest, 'user' | 'devicePeer' | 'adminKeyId'>,
): string {
  const parts: string[] = [];
  if (request.user) {
    parts.push(`user=${request.user.id}`);
  }
  if (request.devicePeer) {
    parts.push(`device=${request.devicePeer.deviceId}`);
  }
  if (request.adminKeyId) {
    parts.push(`key=${request.adminKeyId}`);
  }
  return parts.length ? parts.join(' ') : 'anonymous';
}

export const debugLine = (
  listener: RequestListener,
  request: Pick<
    FastifyRequest,
    | 'method'
    | 'url'
    | 'routeOptions'
    | 'params'
    | 'user'
    | 'devicePeer'
    | 'adminKeyId'
  >,
  status: number,
  elapsedMs: number,
): string =>
  `${listener} ${request.method} ${debugPath(request, status)} ${status} ${Math.max(0, Math.round(elapsedMs))}ms ${debugCaller(request)}`;

// After the answer is sent, so it never delays or changes one. Costs one
// comparison while debug mode is off.
export const debugRequestHook =
  (listener: RequestListener) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!debugOn()) {
      return;
    }
    logger.log(
      debugLine(listener, request, reply.statusCode, reply.elapsedTime),
    );
  };
