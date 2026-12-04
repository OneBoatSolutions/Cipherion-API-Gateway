import { Prisma } from '../generated/cipseq/client.js';
import { buckets, USAGE_PERIODS, type UsagePeriod } from '../cipseq/metrics.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import {
  type PlatformStats,
  platformStats,
  type RawClient,
} from './platform-stats.js';

// Platform-wide counts for the master account, in UTC buckets:
//   today  4 buckets of 6 hours, from midnight
//   week   7 days, ending today
//   month  4 weeks of 7 days (the last 28 days), ending today
//   year   12 calendar months, ending this month
// Every bucket is present, empty ones as 0, and the current one is partial.

export const MASTER_METRICS = [
  'encryptions',
  'decryptions',
  'accountsCreated',
  'accountsDeleted',
  'projectsCreated',
  'projectsArchived',
  'projectsDeleted',
  'groupsCreated',
  'groupsArchived',
  'groupsDeleted',
  'devicesRegistered',
  'membersRevoked',
  'devicesRevoked',
] as const;
export type MasterMetric = (typeof MASTER_METRICS)[number];

export type MasterCounts = Record<MasterMetric, number>;
export interface MasterBucket extends MasterCounts {
  start: Date;
  end: Date;
}
export interface MasterCountsPeriod {
  start: Date;
  end: Date;
  totals: MasterCounts;
  series: MasterBucket[];
}
// The counts with their buckets, then the platform statistics for the whole
// period (platform-stats.ts).
export type MasterPeriod = MasterCountsPeriod & PlatformStats;

type Range = { start: Date; end: Date };
export type PeriodBuckets = Record<UsagePeriod, Range[]>;

// One row per hour today and per day before that: fine enough for every
// period's buckets, which all start on an hour (today) or a midnight.
export interface CountRow {
  bucket: string;
  count: number;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEKS_IN_MONTH = 4;

export function masterBuckets(now: Date): PeriodBuckets {
  const week = buckets('week', now);
  // Tomorrow's midnight, so the last week includes today.
  const end = week[week.length - 1].end.getTime();
  const month = Array.from({ length: WEEKS_IN_MONTH }, (_, index) => ({
    start: new Date(end - (WEEKS_IN_MONTH - index) * 7 * DAY),
    end: new Date(end - (WEEKS_IN_MONTH - index - 1) * 7 * DAY),
  }));
  return {
    today: buckets('today', now),
    week,
    month,
    year: buckets('year', now),
  };
}

const firstStart = (periods: PeriodBuckets) =>
  new Date(
    Math.min(...USAGE_PERIODS.map((p) => periods[p][0].start.getTime())),
  );

// Rows are counted from `from`, up to `to` when given, hourly from `hourlyFrom`
// and daily before it: fine enough for every bucket, which all start on an hour
// or a midnight.
interface RowWindow {
  from: Date;
  to?: Date;
  hourlyFrom: Date;
}

// Table and column names come only from the calls below, never from a request.
function bucketSql(column: string, hourlyFrom: Date) {
  const ref = Prisma.raw(`"${column}"`);
  return Prisma.sql`to_char(CASE WHEN ${ref} >= ${hourlyFrom}
      THEN date_trunc('hour', ${ref}) ELSE date_trunc('day', ${ref}) END,
      'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
}

const windowSql = (column: string, window: RowWindow) => {
  const ref = Prisma.raw(`"${column}"`);
  return window.to
    ? Prisma.sql`${ref} >= ${window.from} AND ${ref} < ${window.to}`
    : Prisma.sql`${ref} >= ${window.from}`;
};

function cipseqRows(
  db: RawClient,
  table: string,
  column: string,
  window: RowWindow,
  condition: Prisma.Sql = Prisma.empty,
): Promise<CountRow[]> {
  return db.$queryRaw<CountRow[]>`
    SELECT ${bucketSql(column, window.hourlyFrom)} AS "bucket",
      count(*)::int AS "count"
    FROM ${Prisma.raw(`"${table}"`)}
    WHERE ${windowSql(column, window)} ${condition}
    GROUP BY 1`;
}

const actionIn = (actions: string[]) =>
  Prisma.sql`AND "action" IN (${Prisma.join(actions)})`;

// The auth database has its own client, so the same query is written out.
function accountRows(window: RowWindow): Promise<CountRow[]> {
  return prisma.$queryRaw<CountRow[]>`
    SELECT ${bucketSql('createdAt', window.hourlyFrom)} AS "bucket",
      count(*)::int AS "count"
    FROM "user"
    WHERE ${windowSql('createdAt', window)}
    GROUP BY 1`;
}

// The 13 counts, as truncated rows.
async function countRows(
  window: RowWindow,
  db: RawClient = cipseqPrisma,
  sequential = false,
): Promise<Record<MasterMetric, CountRow[]>> {
  const rows =
    (table: string, column: string, condition: Prisma.Sql = Prisma.empty) =>
    () =>
      cipseqRows(db, table, column, window, condition);
  const queries: Record<MasterMetric, () => Promise<CountRow[]>> = {
    encryptions: rows(
      'envelopeDelivery',
      'createdAt',
      Prisma.sql`AND "operation" = 'ENCRYPT'`,
    ),
    decryptions: rows(
      'envelopeDelivery',
      'createdAt',
      Prisma.sql`AND "operation" = 'DECRYPT'`,
    ),
    accountsCreated: () => accountRows(window),
    // Deleting an account isn't possible yet, so this stays 0 until the
    // delete-account work writes account.deleted.
    accountsDeleted: rows(
      'auditEvent',
      'createdAt',
      actionIn(['account.deleted']),
    ),
    // Created counts include rows deleted since: a deleted row stays. Archives
    // are counted from the audit trail, because un-archiving clears archivedAt.
    projectsCreated: rows('project', 'createdAt'),
    projectsArchived: rows(
      'auditEvent',
      'createdAt',
      actionIn(['project.archived']),
    ),
    projectsDeleted: rows('project', 'deletedAt'),
    groupsCreated: rows('group', 'createdAt'),
    groupsArchived: rows(
      'auditEvent',
      'createdAt',
      actionIn(['group.archived']),
    ),
    groupsDeleted: rows('group', 'deletedAt'),
    devicesRegistered: rows('device', 'createdAt'),
    membersRevoked: rows(
      'auditEvent',
      'createdAt',
      actionIn(['group.member_revoked', 'project.member_revoked']),
    ),
    // From a group, from a project, and by the device's own user everywhere.
    devicesRevoked: rows(
      'auditEvent',
      'createdAt',
      actionIn(['device.revoked']),
    ),
  };
  const entries: (readonly [MasterMetric, CountRow[]])[] = [];
  if (sequential) {
    for (const metric of MASTER_METRICS) {
      entries.push([metric, await queries[metric]()]);
    }
  } else {
    entries.push(
      ...(await Promise.all(
        MASTER_METRICS.map(
          async (metric) => [metric, await queries[metric]()] as const,
        ),
      )),
    );
  }
  return Object.fromEntries(entries) as Record<MasterMetric, CountRow[]>;
}

export async function masterMetrics(
  now = new Date(),
): Promise<Record<UsagePeriod, MasterPeriod>> {
  const periods = masterBuckets(now);
  const rows = await countRows({
    from: firstStart(periods),
    hourlyFrom: periods.today[0].start,
  });
  const counts = fillPeriods(periods, rows);
  const stats = await Promise.all(
    USAGE_PERIODS.map((period) => platformStats(counts[period], now)),
  );
  return Object.fromEntries(
    USAGE_PERIODS.map((period, index) => [
      period,
      { ...counts[period], ...stats[index] },
    ]),
  ) as Record<UsagePeriod, MasterPeriod>;
}

const zeros = (): MasterCounts =>
  Object.fromEntries(MASTER_METRICS.map((m) => [m, 0])) as MasterCounts;

// Places each row in the bucket that contains it. A row truncated to before
// the first bucket (a range starting mid-hour or mid-day) goes in the first.
// Totals are the sum of the series.
export function fillSeries(
  ranges: Range[],
  rows: Record<MasterMetric, CountRow[]>,
): MasterCountsPeriod {
  const series: MasterBucket[] = ranges.map((range) => ({
    ...range,
    ...zeros(),
  }));
  const totals = zeros();
  const first = ranges[0].start.getTime();
  for (const metric of MASTER_METRICS) {
    for (const row of rows[metric] ?? []) {
      const at = Math.max(new Date(row.bucket).getTime(), first);
      const bucket = series.find(
        ({ start, end }) => start.getTime() <= at && at < end.getTime(),
      );
      if (bucket) {
        bucket[metric] += Number(row.count);
        totals[metric] += Number(row.count);
      }
    }
  }
  return {
    start: ranges[0].start,
    end: ranges[ranges.length - 1].end,
    totals,
    series,
  };
}

// Each period's buckets filled from the same rows. Rows before a period's
// first bucket belong to a longer period, so they're left out here.
export function fillPeriods(
  periods: PeriodBuckets,
  rows: Record<MasterMetric, CountRow[]>,
): Record<UsagePeriod, MasterCountsPeriod> {
  return Object.fromEntries(
    USAGE_PERIODS.map((period) => {
      const start = periods[period][0].start;
      const inPeriod = Object.fromEntries(
        MASTER_METRICS.map((metric) => [
          metric,
          (rows[metric] ?? []).filter(
            (row) => new Date(row.bucket).getTime() >= start.getTime(),
          ),
        ]),
      ) as Record<MasterMetric, CountRow[]>;
      return [period, fillSeries(periods[period], inPeriod)];
    }),
  ) as Record<UsagePeriod, MasterCountsPeriod>;
}

// A custom range: at most a year, so live queries stay bounded.
export const MAX_RANGE_DAYS = 366;
const HOURLY_UP_TO_MS = 2 * DAY;
const DAILY_UP_TO_MS = 92 * DAY;
// A live range's queries are stopped after this, answering 503.
export const RANGE_STATEMENT_TIMEOUT_MS = 30_000;

export type RangeUnit = 'hour' | 'day' | 'month';

export const rangeUnit = (range: Range): RangeUnit => {
  const span = range.end.getTime() - range.start.getTime();
  return span <= HOURLY_UP_TO_MS
    ? 'hour'
    : span <= DAILY_UP_TO_MS
      ? 'day'
      : 'month';
};

function nextBoundary(at: Date, unit: RangeUnit): Date {
  switch (unit) {
    case 'hour':
      return new Date((Math.floor(at.getTime() / HOUR) + 1) * HOUR);
    case 'day':
      return new Date((Math.floor(at.getTime() / DAY) + 1) * DAY);
    case 'month':
      return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  }
}

// UTC hours, days or calendar months; the first and last can be partial.
export function rangeBuckets(range: Range): Range[] {
  const unit = rangeUnit(range);
  const result: Range[] = [];
  let start = range.start;
  while (start < range.end) {
    const next = nextBoundary(start, unit);
    const end = next < range.end ? next : range.end;
    result.push({ start, end });
    start = end;
  }
  return result;
}

// Computed now, from the databases, inside a transaction whose statements stop
// after RANGE_STATEMENT_TIMEOUT_MS.
export async function rangeMetrics(
  range: Range,
  now = new Date(),
): Promise<MasterPeriod> {
  const ranges = rangeBuckets(range);
  const hourly = rangeUnit(range) === 'hour';
  return cipseqPrisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = ${RANGE_STATEMENT_TIMEOUT_MS}`,
      );
      const rows = await countRows(
        {
          from: range.start,
          to: range.end,
          hourlyFrom: hourly ? range.start : range.end,
        },
        tx,
        true,
      );
      const counts = fillSeries(ranges, rows);
      const stats = await platformStats(range, now, tx, true);
      return { ...counts, ...stats };
    },
    { timeout: RANGE_STATEMENT_TIMEOUT_MS + 5_000 },
  );
}
