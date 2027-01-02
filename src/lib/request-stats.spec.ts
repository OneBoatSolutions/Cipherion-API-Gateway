const executeRaw = vi.fn();
vi.mock('./cipseq-prisma.js', () => ({
  cipseqPrisma: { $executeRaw: (...args: unknown[]) => executeRaw(...args) },
}));

import {
  closeRequestStats,
  flushRequestStats,
  pendingRequestStats,
  recordRequest,
  routeOf,
  UNMATCHED_ROUTE,
} from './request-stats.js';

const request = (method: string, url: string, template?: string) =>
  ({ method, url, routeOptions: { url: template } }) as never;

describe('request stats', () => {
  beforeEach(async () => {
    // Clears what the last test left, then starts counting calls afresh.
    executeRaw.mockResolvedValue(0);
    await closeRequestStats();
    executeRaw.mockReset().mockResolvedValue(0);
  });

  it.each([
    ['GET', '/api/v1', '/api/v1'],
    ['GET', '/api/v1/health', '/api/v1/health'],
    ['GET', '/api/v1/ready', '/api/v1/ready'],
    ['GET', '/api/v1/docs/static/index.html', '/api/v1/docs/*'],
    ['GET', '/api/v1/master/metrics', '/api/v1/master/metrics'],
    ['GET', '/api/v1/admin/metrics?from=x', '/api/v1/admin/metrics'],
    ['OPTIONS', '/api/v1/workspace', '/api/v1/workspace'],
  ])('skips %s %s', (method, url, template) => {
    expect(routeOf(request(method, url, template), 200)).toBeNull();
  });

  it('keeps the template, never the path', () => {
    expect(
      routeOf(
        request(
          'GET',
          '/api/v1/cipseq/projects/0193a0f0-0000-7000-8000-000000000000',
          '/api/v1/cipseq/projects/:id',
        ),
        200,
      ),
    ).toBe('/api/v1/cipseq/projects/:id');
  });

  it('groups requests for no route', () => {
    expect(routeOf(request('GET', '/wp-admin.php'), 404)).toBe(UNMATCHED_ROUTE);
  });

  it('keeps a plain Better Auth path, but not a 404 or an odd one', () => {
    const wildcard = '/api/v1/auth/*';
    expect(
      routeOf(request('POST', '/api/v1/auth/sign-in/email?x=1', wildcard), 200),
    ).toBe('/api/v1/auth/sign-in/email');
    expect(
      routeOf(request('GET', '/api/v1/auth/reset-password/abc', wildcard), 404),
    ).toBe(UNMATCHED_ROUTE);
    expect(
      routeOf(request('GET', '/api/v1/auth/callback/Token.X', wildcard), 200),
    ).toBe(UNMATCHED_ROUTE);
  });

  it('adds requests in the same hour, route and status together', () => {
    const now = new Date('2026-12-04T10:15:00Z');
    recordRequest('MAIN', 'GET', '/api/v1/workspace', 200, 10.4, now);
    recordRequest('MAIN', 'GET', '/api/v1/workspace', 200, 20, now);
    recordRequest('MAIN', 'GET', '/api/v1/workspace', 500, 5, now);

    const rows = pendingRequestStats();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      hour: new Date('2026-12-04T10:00:00Z'),
      listener: 'MAIN',
      count: 2,
      totalMs: 30,
    });
  });

  it('keeps the counts when a flush fails, and sends them with the next', async () => {
    const now = new Date('2026-12-04T10:15:00Z');
    recordRequest(
      'ENGINE',
      'POST',
      '/api/v1/cipseq/crypto/encrypt',
      200,
      7,
      now,
    );
    executeRaw.mockRejectedValueOnce(new Error('down'));

    await flushRequestStats();
    expect(pendingRequestStats()).toHaveLength(1);

    recordRequest(
      'ENGINE',
      'POST',
      '/api/v1/cipseq/crypto/encrypt',
      200,
      3,
      now,
    );
    await flushRequestStats();

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(pendingRequestStats()).toHaveLength(0);
    // The joined VALUES list is one Sql object.
    const values = (executeRaw.mock.calls[1][1] as { values: unknown[] })
      .values;
    expect(values).toContain(2);
    expect(values).toContain(10);
  });

  it('does nothing with no counts', async () => {
    await flushRequestStats();
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
