vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: {} }));
vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

import { UNMATCHED_ROUTE } from '../lib/request-stats.js';
import {
  areaOf,
  outcomeCounts,
  type RequestRow,
  requestSections,
} from './platform-stats.js';

const row = (overrides: Partial<RequestRow>): RequestRow => ({
  listener: 'MAIN',
  method: 'GET',
  route: '/api/v1/workspace',
  status: 200,
  count: 1,
  totalMs: 10,
  ...overrides,
});

describe('platform stats', () => {
  it.each([
    ['/api/v1/cipseq/projects/:id', 'cipseq'],
    ['/api/v1/workspace', 'cipseq'],
    ['/api/v1/dashboard/profile', 'dashboard'],
    ['/api/v1/auth/sign-in/email', 'auth'],
    ['/api/v1/master/admin-keys', 'master'],
    ['/api/v1/something-new', 'other'],
  ])('puts %s under %s', (route, area) => {
    expect(areaOf(route)).toBe(area);
  });

  it('counts API calls by area, leaving requests for no route out', () => {
    const { apiCalls } = requestSections([
      row({ count: 5 }),
      row({ route: '/api/v1/dashboard/settings', count: 2 }),
      row({ route: UNMATCHED_ROUTE, status: 404, count: 9 }),
    ]);
    expect(apiCalls.total).toBe(7);
    expect(apiCalls.byArea.cipseq).toBe(5);
    expect(apiCalls.byArea.dashboard).toBe(2);
    expect(apiCalls.unmatched).toBe(9);
  });

  it('counts each engine call, refused ones included', () => {
    const { engineCalls } = requestSections([
      row({
        listener: 'ENGINE',
        method: 'POST',
        route: '/api/v1/cipseq/crypto/encrypt',
        count: 4,
      }),
      row({
        listener: 'ENGINE',
        method: 'POST',
        route: '/api/v1/cipseq/crypto/decrypt',
        status: 404,
        count: 2,
      }),
      row({
        listener: 'ENGINE',
        method: 'POST',
        route: '/api/v1/cipseq/devices/:deviceId/certificate/renew',
        count: 1,
      }),
      row({
        listener: 'ENGINE',
        method: 'POST',
        route: '/api/v1/cipseq/crypto/operations/:requestId/result',
        count: 3,
      }),
      row({ listener: 'ENGINE', route: UNMATCHED_ROUTE, count: 1 }),
    ]);
    expect(engineCalls.total).toBe(11);
    expect(engineCalls.byCall).toMatchObject({
      encrypt: 4,
      decrypt: 2,
      renew: 1,
      result: 3,
      other: 1,
      enrol: 0,
    });
  });

  it('lists gateway errors by route and status, most frequent first', () => {
    const { gatewayErrors } = requestSections([
      row({ status: 401, count: 1 }),
      row({ status: 503, count: 4 }),
      row({ status: 200, count: 50 }),
    ]);
    expect(gatewayErrors.distinct).toBe(2);
    expect(gatewayErrors.items.map(({ status }) => status)).toEqual([503, 401]);
  });

  it('keeps the top 10 endpoints, with their average time', () => {
    const rows = Array.from({ length: 12 }, (_, index) =>
      row({ route: `/api/v1/cipseq/r${index}`, count: index + 1, totalMs: 30 }),
    );
    rows.push(
      row({ route: '/api/v1/cipseq/r11', status: 500, count: 2, totalMs: 12 }),
    );

    const { topEndpoints } = requestSections(rows);

    expect(topEndpoints).toHaveLength(10);
    expect(topEndpoints[0]).toEqual({
      listener: 'MAIN',
      method: 'GET',
      route: '/api/v1/cipseq/r11',
      count: 14,
      avgMs: 3,
    });
  });

  it('works out the success rate over results that are in', () => {
    expect(outcomeCounts({ succeeded: 3, failed: 1, unknown: 0 }).rate).toBe(
      0.75,
    );
    expect(outcomeCounts({ succeeded: 1, failed: 1, unknown: 1 }).rate).toBe(
      0.3333,
    );
    expect(outcomeCounts(undefined)).toEqual({
      succeeded: 0,
      failed: 0,
      unknown: 0,
      rate: null,
    });
  });
});
