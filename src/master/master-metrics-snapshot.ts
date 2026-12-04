import { Logger } from '@nestjs/common';
import { USAGE_PERIODS, type UsagePeriod } from '../cipseq/metrics.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import {
  MASTER_METRICS,
  type MasterCounts,
  type MasterMetric,
  type MasterPeriod,
  masterMetrics,
} from './master-metrics.js';
import {
  type Activity,
  API_AREAS,
  ENGINE_CALLS,
  type LeaderboardRow,
  type OutcomeCounts,
  type PlatformStats,
} from './platform-stats.js';

// GET /master/metrics serves a stored snapshot, because computing it counts a
// year of rows in both databases. The snapshot is refreshed at 00:00, 06:00,
// 12:00 and 18:00 UTC: the edges of today's 6-hour buckets, so every bucket
// before the current one is complete and `today` moves to the new day at
// midnight. Data is therefore at most 6 hours old, and `generatedAt` says when.

export interface MasterMetricsSnapshot {
  generatedAt: Date;
  periods: Record<UsagePeriod, MasterPeriod>;
}

const SNAPSHOT_ID = 'master';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
// A few seconds past the boundary, so rows written on the stroke are counted.
const AFTER_BOUNDARY_MS = 5_000;
const RETRY_MS = 5 * 60 * 1000;

const logger = new Logger('MasterMetrics');

// The Unix epoch is a UTC midnight and 6 hours divide a day, so these fall on
// 00:00, 06:00, 12:00 and 18:00 UTC.
export const lastBoundary = (now: Date) =>
  new Date(Math.floor(now.getTime() / SIX_HOURS_MS) * SIX_HOURS_MS);
export const nextBoundary = (now: Date) =>
  new Date(lastBoundary(now).getTime() + SIX_HOURS_MS);

// Raised whenever the stored shape changes: a snapshot with another version is
// refreshed at startup instead of served. 2 added the platform statistics.
export const SNAPSHOT_VERSION = 2;

// Stored as JSON, so the dates come back as ISO strings.
type StoredPeriod = Omit<
  MasterPeriod,
  'start' | 'end' | 'series' | 'leaderboard'
> & {
  start: string;
  end: string;
  series: (Omit<MasterPeriod['series'][number], 'start' | 'end'> & {
    start: string;
    end: string;
  })[];
  leaderboard: (Omit<LeaderboardRow, 'lastOperationAt'> & {
    lastOperationAt: string;
  })[];
};

interface StoredSnapshot {
  version: number;
  periods: Record<UsagePeriod, StoredPeriod>;
}

const countsOf = (stored: Record<MasterMetric, number>): MasterCounts =>
  Object.fromEntries(
    MASTER_METRICS.map((metric) => [metric, stored[metric] ?? 0]),
  ) as MasterCounts;

const recordOf = <K extends string>(
  keys: readonly K[],
  stored: Record<K, number>,
): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, stored[key] ?? 0])) as Record<
    K,
    number
  >;

const outcomeOf = (stored: OutcomeCounts): OutcomeCounts => ({
  succeeded: stored.succeeded,
  failed: stored.failed,
  unknown: stored.unknown,
  rate: stored.rate,
});

const activityOf = (stored: Activity): Activity => ({
  active: stored.active,
  inactive: stored.inactive,
  never: stored.never,
});

// The platform statistics, in the order platformStats() builds them.
export function reviveStats(stored: StoredPeriod): PlatformStats {
  return {
    apiCalls: {
      total: stored.apiCalls.total,
      byArea: recordOf(API_AREAS, stored.apiCalls.byArea),
      unmatched: stored.apiCalls.unmatched,
    },
    engineCalls: {
      total: stored.engineCalls.total,
      byCall: recordOf(ENGINE_CALLS, stored.engineCalls.byCall),
    },
    successRate: {
      encrypt: outcomeOf(stored.successRate.encrypt),
      decrypt: outcomeOf(stored.successRate.decrypt),
    },
    errors: {
      engine: {
        distinct: stored.errors.engine.distinct,
        items: stored.errors.engine.items.map((item) => ({
          operation: item.operation,
          code: item.code,
          count: item.count,
        })),
      },
      gateway: {
        distinct: stored.errors.gateway.distinct,
        items: stored.errors.gateway.items.map((item) => ({
          listener: item.listener,
          method: item.method,
          route: item.route,
          status: item.status,
          count: item.count,
        })),
      },
    },
    latencyByOs: stored.latencyByOs.map((row) => ({
      os: row.os,
      operation: row.operation,
      operations: row.operations,
      avgMs: row.avgMs,
    })),
    bytesByOs: stored.bytesByOs.map((row) => ({
      os: row.os,
      operation: row.operation,
      bytes: row.bytes,
    })),
    leaderboard: stored.leaderboard.map((row) => ({
      userId: row.userId,
      name: row.name,
      email: row.email,
      plan: row.plan,
      operations: row.operations,
      successRate: row.successRate,
      bytesEncrypted: row.bytesEncrypted,
      bytesDecrypted: row.bytesDecrypted,
      avgEncryptMs: row.avgEncryptMs,
      avgDecryptMs: row.avgDecryptMs,
      projects: row.projects,
      lastOperationAt: new Date(row.lastOperationAt),
    })),
    topEndpoints: stored.topEndpoints.map((row) => ({
      listener: row.listener,
      method: row.method,
      route: row.route,
      count: row.count,
      avgMs: row.avgMs,
    })),
    users: activityOf(stored.users),
    projects: activityOf(stored.projects),
  };
}

// jsonb doesn't keep key order, so every object is rebuilt in the order the
// live response used: today, week, month, year; start, end, the metrics, then
// the platform statistics.
export function revivePeriods(
  stored: Record<UsagePeriod, StoredPeriod>,
): Record<UsagePeriod, MasterPeriod> {
  return Object.fromEntries(
    USAGE_PERIODS.map((period) => {
      const value = stored[period];
      return [
        period,
        {
          start: new Date(value.start),
          end: new Date(value.end),
          totals: countsOf(value.totals),
          series: value.series.map((bucket) => ({
            start: new Date(bucket.start),
            end: new Date(bucket.end),
            ...countsOf(bucket),
          })),
          ...reviveStats(value),
        },
      ];
    }),
  ) as Record<UsagePeriod, MasterPeriod>;
}

const isCurrent = (stored: unknown): stored is StoredSnapshot =>
  typeof stored === 'object' &&
  stored !== null &&
  (stored as { version?: unknown }).version === SNAPSHOT_VERSION;

// Callers that arrive while a refresh runs share it instead of starting another.
let inFlight: Promise<MasterMetricsSnapshot> | null = null;

export function refreshMasterMetrics(
  now = new Date(),
): Promise<MasterMetricsSnapshot> {
  inFlight ??= (async () => {
    const periods = await masterMetrics(now);
    // Through JSON, so Dates are stored as ISO strings.
    const stored = JSON.parse(
      JSON.stringify({ version: SNAPSHOT_VERSION, periods }),
    ) as object;
    await cipseqPrisma.masterMetricsSnapshot.upsert({
      where: { id: SNAPSHOT_ID },
      create: { id: SNAPSHOT_ID, generatedAt: now, periods: stored },
      update: { generatedAt: now, periods: stored },
    });
    return { generatedAt: now, periods };
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

// The stored snapshot, or a fresh one if there's none yet or it's from an
// older version (the first start after a deploy, before the startup refresh
// finishes).
export async function readMasterMetrics(): Promise<MasterMetricsSnapshot> {
  const row = await cipseqPrisma.masterMetricsSnapshot.findUnique({
    where: { id: SNAPSHOT_ID },
  });
  if (!row || !isCurrent(row.periods)) {
    return refreshMasterMetrics();
  }
  return {
    generatedAt: row.generatedAt,
    periods: revivePeriods(row.periods.periods),
  };
}

const untilNextRefresh = (now = new Date()) =>
  nextBoundary(now).getTime() - now.getTime() + AFTER_BOUNDARY_MS;

function arm(delayMs: number): void {
  setTimeout(() => void run(false), delayMs).unref(); // never keeps the process alive
}

async function run(onlyIfStale: boolean): Promise<void> {
  try {
    if (onlyIfStale) {
      const row = await cipseqPrisma.masterMetricsSnapshot.findUnique({
        where: { id: SNAPSHOT_ID },
        select: { generatedAt: true, periods: true },
      });
      if (
        !row ||
        !isCurrent(row.periods) ||
        row.generatedAt < lastBoundary(new Date())
      ) {
        await refreshMasterMetrics();
      }
    } else {
      await refreshMasterMetrics();
    }
    arm(untilNextRefresh());
  } catch (error) {
    // The old snapshot stays. Only the error's name and code reach the log.
    const code = (error as { code?: unknown } | null)?.code;
    logger.warn(
      `Refreshing the master metrics failed: ${error instanceof Error ? error.name : 'unknown error'}${typeof code === 'string' ? ` (${code})` : ''}. Retrying in 5 minutes`,
    );
    arm(Math.min(RETRY_MS, untilNextRefresh()));
  }
}

// Called once from main.ts: refreshes now if the snapshot is missing or from
// before the last boundary (so a deploy never serves an old one), then at
// every boundary.
export function scheduleMasterMetricsRefresh(): void {
  void run(true);
}
