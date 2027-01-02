import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_PREFIX } from '../app.setup.js';
import { Prisma } from '../generated/cipseq/client.js';

// Requests per hour, route template and status, for the platform statistics
// (src/master/master-metrics.ts). Counted in memory by an onResponse hook on
// both listeners, and added to apiRequestStat every minute and at shutdown. A
// crash loses at most a minute. Only the route template is kept, never the path,
// so no id, token or query string is stored.

export type RequestListener = 'MAIN' | 'ENGINE';

// Requests for no route, kept apart so scanners never add rows of their own.
export const UNMATCHED_ROUTE = '(unmatched)';

// Built on first use: app.setup.ts imports this file, so API_PREFIX isn't set
// yet while it loads.
let routes:
  | { excluded: Set<string>; excludedPrefixes: string[]; authWildcard: string }
  | undefined;
const knownRoutes = () => {
  const prefix = `/${API_PREFIX}`;
  routes ??= {
    // Not counted at all: the greeting, the probes, the API docs and the
    // metrics routes themselves.
    excluded: new Set([
      prefix,
      `${prefix}/health`,
      `${prefix}/ready`,
      `${prefix}/master/metrics`,
      `${prefix}/admin/metrics`,
    ]),
    excludedPrefixes: [`${prefix}/docs`],
    // Better Auth answers every /auth path through one wildcard route, so the
    // path itself is kept, but only a plain one: its routes have no ids in them.
    authWildcard: `${prefix}/auth/*`,
  };
  return routes;
};
const PLAIN_PATH = /^\/[a-z0-9/-]{1,120}$/;

// A bound on distinct rows between flushes, in case something unexpected
// produces many routes.
const MAX_PENDING = 5000;
const FLUSH_INTERVAL_MS = 60_000;

interface Pending {
  hour: Date;
  listener: RequestListener;
  method: string;
  route: string;
  status: number;
  count: number;
  totalMs: number;
}

const pending = new Map<string, Pending>();
let timer: NodeJS.Timeout | undefined;
let flushFailing = false;

const logger = new Logger('RequestStats');

// The route to count the request under, or null to skip it.
export function routeOf(
  request: Pick<FastifyRequest, 'method' | 'url' | 'routeOptions'>,
  status: number,
): string | null {
  if (request.method === 'OPTIONS') {
    return null;
  }
  const template = request.routeOptions.url;
  if (!template) {
    return UNMATCHED_ROUTE;
  }
  const { excluded, excludedPrefixes, authWildcard } = knownRoutes();
  if (
    excluded.has(template) ||
    excludedPrefixes.some((prefix) => template.startsWith(prefix))
  ) {
    return null;
  }
  if (template === authWildcard) {
    const path = request.url.split('?')[0];
    return status !== 404 && PLAIN_PATH.test(path) ? path : UNMATCHED_ROUTE;
  }
  return template;
}

const hourOf = (now: Date) =>
  new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);

export function recordRequest(
  listener: RequestListener,
  method: string,
  route: string,
  status: number,
  elapsedMs: number,
  now = new Date(),
): void {
  const hour = hourOf(now);
  const key = `${hour.getTime()}|${listener}|${method}|${route}|${status}`;
  const row = pending.get(key);
  const ms = Math.max(0, Math.round(elapsedMs));
  if (row) {
    row.count += 1;
    row.totalMs += ms;
  } else if (pending.size < MAX_PENDING) {
    pending.set(key, {
      hour,
      listener,
      method,
      route,
      status,
      count: 1,
      totalMs: ms,
    });
  }
  timer ??= setInterval(() => void flushRequestStats(), FLUSH_INTERVAL_MS);
  timer.unref(); // never keeps the process alive
}

// After the answer is sent, so it never delays or changes one.
export const requestStatsHook =
  (listener: RequestListener) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const route = routeOf(request, reply.statusCode);
    if (route) {
      recordRequest(
        listener,
        request.method,
        route,
        reply.statusCode,
        reply.elapsedTime,
      );
    }
  };

// Adds the counts so far to the table. Several gateways can flush at once: each
// adds to the row. A failed write keeps its counts for the next try.
export async function flushRequestStats(): Promise<void> {
  if (pending.size === 0) {
    return;
  }
  const rows = [...pending.values()];
  pending.clear();
  try {
    // Loaded here, not at import: app.setup.ts imports this file, and the
    // client needs the database URL, which not every importer has.
    const { cipseqPrisma } = await import('./cipseq-prisma.js');
    await cipseqPrisma.$executeRaw`
      INSERT INTO "apiRequestStat"
        ("hour", "listener", "method", "route", "status", "count", "totalMs")
      VALUES ${Prisma.join(
        rows.map(
          (row) =>
            Prisma.sql`(${row.hour}, ${row.listener}::"RequestListener", ${row.method}, ${row.route}, ${row.status}, ${row.count}, ${row.totalMs})`,
        ),
      )}
      ON CONFLICT ("hour", "listener", "method", "route", "status") DO UPDATE
      SET "count" = "apiRequestStat"."count" + EXCLUDED."count",
        "totalMs" = "apiRequestStat"."totalMs" + EXCLUDED."totalMs"`;
    if (flushFailing) {
      flushFailing = false;
      logger.log('Request counts are being saved again');
    }
  } catch (error) {
    for (const row of rows) {
      const key = `${row.hour.getTime()}|${row.listener}|${row.method}|${row.route}|${row.status}`;
      const current = pending.get(key);
      if (current) {
        current.count += row.count;
        current.totalMs += row.totalMs;
      } else if (pending.size < MAX_PENDING) {
        pending.set(key, row);
      }
    }
    if (!flushFailing) {
      flushFailing = true;
      logger.warn(
        `Could not save request counts: ${error instanceof Error ? error.name : 'unknown error'}. Keeping them for the next try`,
      );
    }
  }
}

// At shutdown, after the listeners stop.
export async function closeRequestStats(): Promise<void> {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  await flushRequestStats();
}

// Tests only.
export function pendingRequestStats(): Pending[] {
  return [...pending.values()];
}
