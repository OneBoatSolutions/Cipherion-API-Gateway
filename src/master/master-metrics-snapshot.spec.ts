import type { UsagePeriod } from '../cipseq/metrics.js';
import {
  fillPeriods,
  type MasterPeriod,
  masterBuckets,
} from './master-metrics.js';
import type { PlatformStats } from './platform-stats.js';
import {
  lastBoundary,
  nextBoundary,
  revivePeriods,
} from './master-metrics-snapshot.js';

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: {} }));
vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

const at = (iso: string) => new Date(iso);
const iso = (date: Date) => date.toISOString();

describe('master metrics snapshot', () => {
  it.each([
    [
      '2026-11-14T05:59:59.999Z',
      '2026-11-14T00:00:00.000Z',
      '2026-11-14T06:00:00.000Z',
    ],
    [
      '2026-11-14T06:00:00.000Z',
      '2026-11-14T06:00:00.000Z',
      '2026-11-14T12:00:00.000Z',
    ],
    [
      '2026-11-14T06:00:05.000Z',
      '2026-11-14T06:00:00.000Z',
      '2026-11-14T12:00:00.000Z',
    ],
    [
      '2026-11-14T13:30:00.000Z',
      '2026-11-14T12:00:00.000Z',
      '2026-11-14T18:00:00.000Z',
    ],
    // The last one of the day rolls over to the next midnight.
    [
      '2026-11-14T23:59:59.000Z',
      '2026-11-14T18:00:00.000Z',
      '2026-11-15T00:00:00.000Z',
    ],
    [
      '2026-12-31T19:00:00.000Z',
      '2026-12-31T18:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ],
  ])(
    'at %s, the last refresh boundary is %s and the next %s',
    (now, last, next) => {
      expect(iso(lastBoundary(at(now)))).toBe(last);
      expect(iso(nextBoundary(at(now)))).toBe(next);
    },
  );

  const stats: PlatformStats = {
    apiCalls: {
      total: 12,
      byArea: { cipseq: 8, dashboard: 2, auth: 2, master: 0, other: 0 },
      unmatched: 3,
    },
    engineCalls: {
      total: 5,
      byCall: {
        register: 0,
        enrol: 1,
        renew: 0,
        encrypt: 2,
        decrypt: 1,
        result: 1,
        other: 0,
      },
    },
    successRate: {
      encrypt: { succeeded: 1, failed: 1, unknown: 0, rate: 0.5 },
      decrypt: { succeeded: 0, failed: 0, unknown: 0, rate: null },
    },
    errors: {
      engine: {
        distinct: 1,
        items: [{ operation: 'ENCRYPT', code: 'IO_ERROR', count: 1 }],
      },
      gateway: {
        distinct: 1,
        items: [
          {
            listener: 'ENGINE',
            method: 'POST',
            route: '/api/v1/cipseq/crypto/decrypt',
            status: 404,
            count: 1,
          },
        ],
      },
    },
    latencyByOs: [
      { os: 'WINDOWS', operation: 'ENCRYPT', operations: 2, avgMs: 40 },
    ],
    bytesByOs: [{ os: 'WINDOWS', operation: 'ENCRYPT', bytes: 2048 }],
    leaderboard: [
      {
        userId: 'user-1',
        name: 'Ada',
        email: 'ada@example.com',
        plan: 'FREE',
        operations: 2,
        successRate: 0.5,
        bytesEncrypted: 2048,
        bytesDecrypted: 0,
        avgEncryptMs: 40,
        avgDecryptMs: null,
        projects: 1,
        lastOperationAt: at('2026-11-14T07:30:00.000Z'),
      },
    ],
    topEndpoints: [
      {
        listener: 'MAIN',
        method: 'GET',
        route: '/api/v1/workspace',
        count: 6,
        avgMs: 12,
      },
    ],
    users: { active: 1, inactive: 2, never: 3 },
    projects: { active: 1, inactive: 0, never: 1 },
  };

  const withStats = (
    periods: ReturnType<typeof fillPeriods>,
  ): Record<UsagePeriod, MasterPeriod> =>
    Object.fromEntries(
      Object.entries(periods).map(([period, value]) => [
        period,
        { ...value, ...stats },
      ]),
    ) as Record<UsagePeriod, MasterPeriod>;

  it('gets the stored periods back with their dates', () => {
    const periods = withStats(
      fillPeriods(masterBuckets(at('2026-11-14T12:00:05.000Z')), {
        encryptions: [{ bucket: '2026-11-14T07:00:00Z', count: 4 }],
      } as never),
    );
    const stored = JSON.parse(JSON.stringify(periods)) as never;

    const revived = revivePeriods(stored);

    expect(revived).toEqual(periods);
    expect(revived.today.start).toBeInstanceOf(Date);
    expect(revived.today.series[1].end).toBeInstanceOf(Date);
    expect(revived.today.series[1].encryptions).toBe(4);
    expect(revived.week.leaderboard[0].lastOperationAt).toBeInstanceOf(Date);
  });

  it('puts the keys back in order, since jsonb reorders them', () => {
    const periods = withStats(
      fillPeriods(masterBuckets(at('2026-11-14T12:00:05.000Z')), {} as never),
    );
    // Reverse every object's keys, as a stand-in for jsonb's order.
    const scramble = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(scramble)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, inner]) => [key, scramble(inner)]),
            )
          : value;
    const stored = scramble(JSON.parse(JSON.stringify(periods))) as never;

    const revived = revivePeriods(stored);

    expect(JSON.stringify(revived)).toBe(JSON.stringify(periods));
    expect(Object.keys(revived)).toEqual(['today', 'week', 'month', 'year']);
  });
});
