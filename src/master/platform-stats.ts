import { effectivePlan, isMaster } from '../cipseq/plan-limits.js';
import { RESULT_TIMEOUT_MS } from '../cipseq/operation-audit.js';
import { Prisma } from '../generated/cipseq/client.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import { UNMATCHED_ROUTE } from '../lib/request-stats.js';

// The platform statistics for one range, beside the master metrics' counts
// (master-metrics.ts). A new statistic goes in platformStats().
//
// Sources:
//   - apiRequestStat (src/lib/request-stats.ts): API and engine calls, gateway
//     errors, top endpoints. Hourly, so a range is matched by the hour it
//     starts in, and counted only since the counter was deployed.
//   - envelopeDelivery: success rates, engine errors, latency and data by OS,
//     the leaderboard, active and inactive. Latency, sizes and error codes are
//     the engines' claims: fine for statistics, never for billing.

export interface StatsRange {
  start: Date;
  end: Date;
}

export const API_AREAS = [
  'cipseq',
  'dashboard',
  'auth',
  'master',
  'other',
] as const;
export type ApiArea = (typeof API_AREAS)[number];

export const ENGINE_CALLS = [
  'register',
  'enrol',
  'renew',
  'encrypt',
  'decrypt',
  'result',
  'other',
] as const;
export type EngineCall = (typeof ENGINE_CALLS)[number];

export interface OutcomeCounts {
  succeeded: number;
  failed: number;
  // No result 10 minutes after the fetch.
  unknown: number;
  // succeeded / (succeeded + failed + unknown), null with none of them.
  rate: number | null;
}

export interface EngineError {
  operation: 'ENCRYPT' | 'DECRYPT';
  code: string;
  count: number;
}

export interface GatewayError {
  listener: 'MAIN' | 'ENGINE';
  method: string;
  route: string;
  status: number;
  count: number;
}

export interface LeaderboardRow {
  userId: string;
  name: string | null;
  email: string | null;
  // MASTER, FREE, or a paid tier's code in upper case.
  plan: string;
  operations: number;
  successRate: number | null;
  bytesEncrypted: number;
  bytesDecrypted: number;
  avgEncryptMs: number | null;
  avgDecryptMs: number | null;
  projects: number;
  lastOperationAt: Date;
}

export interface Endpoint {
  listener: 'MAIN' | 'ENGINE';
  method: string;
  route: string;
  count: number;
  avgMs: number;
}

export interface Activity {
  active: number;
  inactive: number;
  never: number;
}

export interface PlatformStats {
  apiCalls: {
    total: number;
    byArea: Record<ApiArea, number>;
    unmatched: number;
  };
  engineCalls: { total: number; byCall: Record<EngineCall, number> };
  successRate: { encrypt: OutcomeCounts; decrypt: OutcomeCounts };
  errors: {
    engine: { distinct: number; items: EngineError[] };
    gateway: { distinct: number; items: GatewayError[] };
  };
  latencyByOs: {
    os: string;
    operation: 'ENCRYPT' | 'DECRYPT';
    operations: number;
    avgMs: number | null;
  }[];
  bytesByOs: { os: string; operation: 'ENCRYPT' | 'DECRYPT'; bytes: number }[];
  leaderboard: LeaderboardRow[];
  topEndpoints: Endpoint[];
  users: Activity;
  projects: Activity;
}

export const LEADERBOARD_SIZE = 100;
export const TOP_ENDPOINTS = 10;
export const INACTIVE_AFTER_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

// Raw queries go through this, so a live range can run them inside a
// transaction with a statement timeout.
export type RawClient = Pick<typeof cipseqPrisma, '$queryRaw'>;

const API_PATH = '/api/v1/';
const ENGINE_ROUTES: Record<string, EngineCall> = {
  'POST /api/v1/cipseq/devices': 'register',
  'POST /api/v1/cipseq/devices/:deviceId/certificate': 'enrol',
  'POST /api/v1/cipseq/devices/:deviceId/certificate/renew': 'renew',
  'POST /api/v1/cipseq/crypto/encrypt': 'encrypt',
  'POST /api/v1/cipseq/crypto/decrypt': 'decrypt',
  'POST /api/v1/cipseq/crypto/operations/:requestId/result': 'result',
};

export function areaOf(route: string): ApiArea {
  const first = route.startsWith(API_PATH)
    ? route.slice(API_PATH.length).split('/')[0]
    : '';
  switch (first) {
    case 'cipseq':
    case 'workspace':
      return 'cipseq';
    case 'dashboard':
      return 'dashboard';
    case 'auth':
      return 'auth';
    case 'master':
    case 'admin':
      return 'master';
    default:
      return 'other';
  }
}

const zeroRecord = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;

const avg = (value: number | string | null) =>
  value === null ? null : Math.round(Number(value));

export interface RequestRow {
  listener: 'MAIN' | 'ENGINE';
  method: string;
  route: string;
  status: number;
  count: number;
  totalMs: number;
}

// a, b, the gateway half of d, and h, from one query's rows.
export function requestSections(rows: RequestRow[]): Pick<
  PlatformStats,
  'apiCalls' | 'engineCalls' | 'topEndpoints'
> & {
  gatewayErrors: PlatformStats['errors']['gateway'];
} {
  const byArea = zeroRecord(API_AREAS);
  const byCall = zeroRecord(ENGINE_CALLS);
  let unmatched = 0;
  const endpoints = new Map<string, Endpoint & { totalMs: number }>();
  const errors: GatewayError[] = [];

  for (const row of rows) {
    if (row.route === UNMATCHED_ROUTE) {
      if (row.listener === 'MAIN') {
        unmatched += row.count;
      } else {
        byCall.other += row.count;
      }
      continue;
    }
    if (row.listener === 'MAIN') {
      byArea[areaOf(row.route)] += row.count;
    } else {
      byCall[ENGINE_ROUTES[`${row.method} ${row.route}`] ?? 'other'] +=
        row.count;
    }
    if (row.status >= 400) {
      errors.push({
        listener: row.listener,
        method: row.method,
        route: row.route,
        status: row.status,
        count: row.count,
      });
    }
    const key = `${row.listener} ${row.method} ${row.route}`;
    const endpoint = endpoints.get(key) ?? {
      listener: row.listener,
      method: row.method,
      route: row.route,
      count: 0,
      avgMs: 0,
      totalMs: 0,
    };
    endpoint.count += row.count;
    endpoint.totalMs += row.totalMs;
    endpoints.set(key, endpoint);
  }

  const sum = (values: Record<string, number>) =>
    Object.values(values).reduce((total, value) => total + value, 0);
  const byRoute = (a: { route: string; method: string }, b: typeof a) =>
    a.route.localeCompare(b.route) || a.method.localeCompare(b.method);
  errors.sort(
    (a, b) => b.count - a.count || byRoute(a, b) || a.status - b.status,
  );

  return {
    apiCalls: { total: sum(byArea), byArea, unmatched },
    engineCalls: { total: sum(byCall), byCall },
    topEndpoints: [...endpoints.values()]
      .sort((a, b) => b.count - a.count || byRoute(a, b))
      .slice(0, TOP_ENDPOINTS)
      .map(({ totalMs, ...endpoint }) => ({
        ...endpoint,
        avgMs: endpoint.count === 0 ? 0 : Math.round(totalMs / endpoint.count),
      })),
    gatewayErrors: { distinct: errors.length, items: errors },
  };
}

function requestRows(db: RawClient, range: StatsRange) {
  return db.$queryRaw<RequestRow[]>`
    SELECT "listener"::text AS "listener", "method", "route", "status",
      sum("count")::float8 AS "count", sum("totalMs")::float8 AS "totalMs"
    FROM "apiRequestStat"
    WHERE "hour" >= date_trunc('hour', ${range.start}::timestamp)
      AND "hour" < ${range.end}
    GROUP BY 1, 2, 3, 4`;
}

// What the operation audit shows as UNKNOWN: still PENDING 10 minutes after
// the fetch, as of the range end or now, whichever is first.
const unknownSql = (asOf: Date) =>
  Prisma.sql`"outcome" = 'PENDING' AND "createdAt" < ${new Date(asOf.getTime() - RESULT_TIMEOUT_MS)}`;

const inRange = (range: StatsRange, alias = '') =>
  Prisma.sql`${Prisma.raw(alias)}"createdAt" >= ${range.start} AND ${Prisma.raw(alias)}"createdAt" < ${range.end}`;

interface OutcomeRow {
  operation: 'ENCRYPT' | 'DECRYPT';
  succeeded: number;
  failed: number;
  unknown: number;
}

function outcomeRows(db: RawClient, range: StatsRange, asOf: Date) {
  return db.$queryRaw<OutcomeRow[]>`
    SELECT "operation"::text AS "operation",
      count(*) FILTER (WHERE "outcome" = 'SUCCEEDED')::int AS "succeeded",
      count(*) FILTER (WHERE "outcome" = 'FAILED')::int AS "failed",
      count(*) FILTER (WHERE ${unknownSql(asOf)})::int AS "unknown"
    FROM "envelopeDelivery"
    WHERE ${inRange(range)}
    GROUP BY 1`;
}

export function outcomeCounts(row: Omit<OutcomeRow, 'operation'> | undefined) {
  const succeeded = row?.succeeded ?? 0;
  const failed = row?.failed ?? 0;
  const unknown = row?.unknown ?? 0;
  return {
    succeeded,
    failed,
    unknown,
    rate: ratio(succeeded, succeeded + failed + unknown),
  };
}

function engineErrorRows(db: RawClient, range: StatsRange) {
  return db.$queryRaw<EngineError[]>`
    SELECT "operation"::text AS "operation",
      COALESCE("errorCode", '(none)') AS "code", count(*)::int AS "count"
    FROM "envelopeDelivery"
    WHERE ${inRange(range)} AND "outcome" = 'FAILED'
    GROUP BY 1, 2
    ORDER BY 3 DESC, 2, 1`;
}

function osRows(db: RawClient, range: StatsRange) {
  return db.$queryRaw<
    {
      os: string;
      operation: 'ENCRYPT' | 'DECRYPT';
      operations: number;
      avgMs: number | null;
      bytes: number;
    }[]
  >`
    SELECT COALESCE(d."os"::text, 'UNKNOWN') AS "os",
      e."operation"::text AS "operation",
      count(*)::int AS "operations",
      avg(e."durationMs")::float8 AS "avgMs",
      COALESCE(sum(e."sizeBytes"), 0)::float8 AS "bytes"
    FROM "envelopeDelivery" e
    JOIN "device" d ON d."id" = e."deviceId"
    WHERE ${inRange(range, 'e.')}
    GROUP BY 1, 2
    ORDER BY 1, 2`;
}

interface LeaderRow {
  userId: string;
  operations: number;
  succeeded: number;
  failed: number;
  unknown: number;
  bytesEncrypted: number;
  bytesDecrypted: number;
  avgEncryptMs: number | null;
  avgDecryptMs: number | null;
  lastOperationAt: Date;
}

function leaderRows(db: RawClient, range: StatsRange, asOf: Date) {
  return db.$queryRaw<LeaderRow[]>`
    SELECT "userId", count(*)::int AS "operations",
      count(*) FILTER (WHERE "outcome" = 'SUCCEEDED')::int AS "succeeded",
      count(*) FILTER (WHERE "outcome" = 'FAILED')::int AS "failed",
      count(*) FILTER (WHERE ${unknownSql(asOf)})::int AS "unknown",
      COALESCE(sum("sizeBytes") FILTER (WHERE "operation" = 'ENCRYPT'), 0)::float8 AS "bytesEncrypted",
      COALESCE(sum("sizeBytes") FILTER (WHERE "operation" = 'DECRYPT'), 0)::float8 AS "bytesDecrypted",
      avg("durationMs") FILTER (WHERE "operation" = 'ENCRYPT')::float8 AS "avgEncryptMs",
      avg("durationMs") FILTER (WHERE "operation" = 'DECRYPT')::float8 AS "avgDecryptMs",
      max("createdAt") AS "lastOperationAt"
    FROM "envelopeDelivery"
    WHERE ${inRange(range)}
    GROUP BY 1
    ORDER BY 2 DESC, 1
    LIMIT ${LEADERBOARD_SIZE}`;
}

// Live projects each user administers or is in a group of, today.
async function projectCounts(userIds: string[]): Promise<Map<string, number>> {
  const [administered, memberships] = await Promise.all([
    cipseqPrisma.project.findMany({
      where: { adminUserId: { in: userIds }, archivedAt: null },
      select: { id: true, adminUserId: true },
    }),
    cipseqPrisma.groupMember.findMany({
      where: {
        userId: { in: userIds },
        group: { archivedAt: null, project: { archivedAt: null } },
      },
      select: { userId: true, group: { select: { projectId: true } } },
    }),
  ]);
  const projects = new Map<string, Set<string>>();
  const add = (userId: string, projectId: string) => {
    const set = projects.get(userId) ?? new Set<string>();
    set.add(projectId);
    projects.set(userId, set);
  };
  for (const { id, adminUserId } of administered) {
    add(adminUserId, id);
  }
  for (const { userId, group } of memberships) {
    add(userId, group.projectId);
  }
  return new Map([...projects].map(([userId, set]) => [userId, set.size]));
}

async function leaderboard(
  db: RawClient,
  range: StatsRange,
  asOf: Date,
): Promise<LeaderboardRow[]> {
  const rows = await leaderRows(db, range, asOf);
  if (rows.length === 0) {
    return [];
  }
  const userIds = rows.map(({ userId }) => userId);
  const [users, projects] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true, emailVerified: true },
    }),
    projectCounts(userIds),
  ]);
  const usersById = new Map(users.map((user) => [user.id, user]));
  // The plan code now, upper-case: MASTER, FREE or a paid tier's.
  const plans = await Promise.all(
    rows.map(async ({ userId }) => {
      const user = usersById.get(userId);
      return user && isMaster(user)
        ? 'MASTER'
        : (await effectivePlan(userId)).code.toUpperCase();
    }),
  );
  return rows.map((row, index) => {
    const user = usersById.get(row.userId);
    return {
      userId: row.userId,
      name: user?.name ?? null,
      email: user?.email ?? null,
      plan: plans[index],
      operations: row.operations,
      successRate: outcomeCounts(row).rate,
      bytesEncrypted: Number(row.bytesEncrypted),
      bytesDecrypted: Number(row.bytesDecrypted),
      avgEncryptMs: avg(row.avgEncryptMs),
      avgDecryptMs: avg(row.avgDecryptMs),
      projects: projects.get(row.userId) ?? 0,
      lastOperationAt: new Date(row.lastOperationAt),
    };
  });
}

// i: users who existed at the range end, by their last operation before it.
async function userActivity(db: RawClient, asOf: Date): Promise<Activity> {
  const threshold = new Date(asOf.getTime() - INACTIVE_AFTER_DAYS * DAY_MS);
  const [total, lastOps] = await Promise.all([
    prisma.user.count({ where: { createdAt: { lt: asOf } } }),
    db.$queryRaw<{ userId: string; active: boolean }[]>`
      SELECT "userId", max("createdAt") >= ${threshold} AS "active"
      FROM "envelopeDelivery"
      WHERE "createdAt" < ${asOf}
      GROUP BY 1`,
  ]);
  // Only users who still exist and existed then.
  const existing = new Set(
    (
      await prisma.user.findMany({
        where: {
          id: { in: lastOps.map(({ userId }) => userId) },
          createdAt: { lt: asOf },
        },
        select: { id: true },
      })
    ).map(({ id }) => id),
  );
  let active = 0;
  let inactive = 0;
  for (const row of lastOps) {
    if (existing.has(row.userId)) {
      if (row.active) {
        active += 1;
      } else {
        inactive += 1;
      }
    }
  }
  return { active, inactive, never: Math.max(0, total - active - inactive) };
}

// j: projects that existed and weren't deleted at the range end.
async function projectActivity(db: RawClient, asOf: Date): Promise<Activity> {
  const threshold = new Date(asOf.getTime() - INACTIVE_AFTER_DAYS * DAY_MS);
  const [row] = await db.$queryRaw<Activity[]>`
    SELECT count(*) FILTER (WHERE "last" >= ${threshold})::int AS "active",
      count(*) FILTER (WHERE "last" < ${threshold})::int AS "inactive",
      count(*) FILTER (WHERE "last" IS NULL)::int AS "never"
    FROM (
      SELECT (
        SELECT max(e."createdAt") FROM "envelopeDelivery" e
        WHERE e."projectId" = p."id" AND e."createdAt" < ${asOf}
      ) AS "last"
      FROM "project" p
      WHERE p."createdAt" < ${asOf}
        AND (p."deletedAt" IS NULL OR p."deletedAt" >= ${asOf})
    ) AS t`;
  return row ?? { active: 0, inactive: 0, never: 0 };
}

// Every section for one range. `now` caps the range end for UNKNOWN and for
// active and inactive, since a current period ends in the future. Inside a
// transaction (`db` is its client), the queries run one at a time: a
// transaction has one connection.
export async function platformStats(
  range: StatsRange,
  now = new Date(),
  db: RawClient = cipseqPrisma,
  sequential = false,
): Promise<PlatformStats> {
  const asOf = new Date(Math.min(range.end.getTime(), now.getTime()));
  const queries = [
    () => requestRows(db, range),
    () => outcomeRows(db, range, asOf),
    () => engineErrorRows(db, range),
    () => osRows(db, range),
    () => leaderboard(db, range, asOf),
    () => userActivity(db, asOf),
    () => projectActivity(db, asOf),
  ] as const;
  const results: unknown[] = [];
  if (sequential) {
    for (const query of queries) {
      results.push(await query());
    }
  } else {
    results.push(...(await Promise.all(queries.map((query) => query()))));
  }
  const [requests, outcomes, engineErrors, byOs, leaders, users, projects] =
    results as [
      RequestRow[],
      OutcomeRow[],
      EngineError[],
      Awaited<ReturnType<typeof osRows>>,
      LeaderboardRow[],
      Activity,
      Activity,
    ];
  const sections = requestSections(
    requests.map((row) => ({
      ...row,
      count: Number(row.count),
      totalMs: Number(row.totalMs),
    })),
  );
  const outcome = (operation: 'ENCRYPT' | 'DECRYPT') =>
    outcomeCounts(outcomes.find((row) => row.operation === operation));
  const engine = engineErrors.map((row) => ({
    ...row,
    count: Number(row.count),
  }));
  return {
    apiCalls: sections.apiCalls,
    engineCalls: sections.engineCalls,
    successRate: { encrypt: outcome('ENCRYPT'), decrypt: outcome('DECRYPT') },
    errors: {
      engine: { distinct: engine.length, items: engine },
      gateway: sections.gatewayErrors,
    },
    latencyByOs: byOs.map(({ os, operation, operations, avgMs }) => ({
      os,
      operation,
      operations,
      avgMs: avg(avgMs),
    })),
    bytesByOs: byOs.map(({ os, operation, bytes }) => ({
      os,
      operation,
      bytes: Number(bytes),
    })),
    leaderboard: leaders,
    topEndpoints: sections.topEndpoints,
    users,
    projects,
  };
}
