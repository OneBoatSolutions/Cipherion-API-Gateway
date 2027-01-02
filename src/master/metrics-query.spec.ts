vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: {} }));
vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

import { BadRequestException } from '@nestjs/common';
import { Prisma } from '../generated/cipseq/client.js';
import { fillSeries, rangeBuckets, rangeUnit } from './master-metrics.js';
import { isCustomRange, isQueryTimeout, parseRange } from './metrics-query.js';

const at = (iso: string) => new Date(iso);
const now = at('2026-12-04T12:00:00.000Z');

describe('custom metrics ranges', () => {
  it('uses the snapshot without from and to', () => {
    expect(isCustomRange({})).toBe(false);
    expect(isCustomRange({ from: '2026-01-01T00:00:00Z' })).toBe(true);
  });

  it.each([
    [{ from: '2026-01-01T00:00:00Z' }, 'Send both'],
    [{ from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }, 'before'],
    [{ from: '2026-12-01T00:00:00Z', to: '2026-12-05T00:00:00Z' }, 'future'],
    [{ from: '2025-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' }, '366'],
  ])('refuses %o', (query, message) => {
    expect(() => parseRange(query, now)).toThrow(BadRequestException);
    expect(() => parseRange(query, now)).toThrow(message);
  });

  it('accepts a full year, and a "to" a few seconds ahead of our clock', () => {
    expect(
      parseRange(
        { from: '2025-12-04T12:00:00Z', to: '2026-12-04T12:00:30Z' },
        now,
      ),
    ).toEqual({ start: at('2025-12-04T12:00:00Z'), end: now });
  });

  it.each([
    ['2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z', 'hour'],
    ['2026-12-01T00:00:00Z', '2026-12-03T00:00:01Z', 'day'],
    ['2026-09-01T00:00:00Z', '2026-12-01T00:00:00Z', 'day'],
    ['2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', 'month'],
  ])('from %s to %s is in %s buckets', (from, to, unit) => {
    expect(rangeUnit({ start: at(from), end: at(to) })).toBe(unit);
  });

  it('makes partial first and last buckets', () => {
    const buckets = rangeBuckets({
      start: at('2026-12-01T10:30:00Z'),
      end: at('2026-12-01T13:15:00Z'),
    });
    expect(buckets.map(({ start, end }) => [start, end])).toEqual([
      [at('2026-12-01T10:30:00Z'), at('2026-12-01T11:00:00Z')],
      [at('2026-12-01T11:00:00Z'), at('2026-12-01T12:00:00Z')],
      [at('2026-12-01T12:00:00Z'), at('2026-12-01T13:00:00Z')],
      [at('2026-12-01T13:00:00Z'), at('2026-12-01T13:15:00Z')],
    ]);
  });

  it('uses calendar months for long ranges', () => {
    const buckets = rangeBuckets({
      start: at('2026-01-15T00:00:00Z'),
      end: at('2026-06-10T00:00:00Z'),
    });
    expect(buckets).toHaveLength(6);
    expect(buckets[1]).toEqual({
      start: at('2026-02-01T00:00:00Z'),
      end: at('2026-03-01T00:00:00Z'),
    });
  });

  it('puts a row truncated to before the range in the first bucket', () => {
    const ranges = rangeBuckets({
      start: at('2026-12-01T10:30:00Z'),
      end: at('2026-12-01T12:00:00Z'),
    });
    const filled = fillSeries(ranges, {
      encryptions: [{ bucket: '2026-12-01T10:00:00Z', count: 2 }],
    } as never);
    expect(filled.series[0].encryptions).toBe(2);
    expect(filled.totals.encryptions).toBe(2);
  });

  it('recognises a stopped query', () => {
    expect(
      isQueryTimeout(
        new Prisma.PrismaClientKnownRequestError('timed out', {
          code: 'P2028',
          clientVersion: 'x',
        }),
      ),
    ).toBe(true);
    expect(
      isQueryTimeout(
        new Error('canceling statement due to statement timeout (57014)'),
      ),
    ).toBe(true);
    expect(isQueryTimeout(new Error('connection refused'))).toBe(false);
  });
});
