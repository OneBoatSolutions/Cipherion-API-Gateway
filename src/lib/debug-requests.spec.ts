import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  debugLine,
  debugOn,
  debugPath,
  debugRequestHook,
  setDebugWindow,
} from './debug-requests.js';

const request = (
  template: string | undefined,
  url: string,
  params: Record<string, string> = {},
  extra: Partial<FastifyRequest> = {},
) =>
  ({
    method: 'GET',
    url,
    routeOptions: { url: template },
    params,
    ...extra,
  }) as unknown as FastifyRequest;

describe('debug requests', () => {
  afterEach(() => {
    setDebugWindow(null);
    vi.restoreAllMocks();
  });

  describe('debugPath', () => {
    it('fills in plain ids and drops the query string', () => {
      expect(
        debugPath(
          request(
            '/api/v1/cipseq/projects/:projectId/groups/:groupId',
            '/api/v1/cipseq/projects/p-1/groups/g_2?secret=x',
            { projectId: 'p-1', groupId: 'g_2' },
          ),
          200,
        ),
      ).toBe('/api/v1/cipseq/projects/p-1/groups/g_2');
    });

    it('never prints an email, a token or a value that is not a plain id', () => {
      expect(
        debugPath(
          request(
            '/api/v1/admin/masters/:email',
            '/api/v1/admin/masters/a%40b.c',
            {
              email: 'boss@cipherion.test',
            },
          ),
          204,
        ),
      ).toBe('/api/v1/admin/masters/:email');
      expect(
        debugPath(
          request('/api/v1/things/:token', '/x', { token: 'abc' }),
          200,
        ),
      ).toBe('/api/v1/things/:token');
      expect(
        debugPath(
          request('/api/v1/users/:userId', '/x', { userId: 'a b\nINJECTED' }),
          200,
        ),
      ).toBe('/api/v1/users/:userId');
    });

    it("keeps Better Auth's plain paths and never prints an unmatched one", () => {
      expect(
        debugPath(
          request('/api/v1/auth/*', '/api/v1/auth/get-session?x=1'),
          200,
        ),
      ).toBe('/api/v1/auth/get-session');
      expect(
        debugPath(request('/api/v1/auth/*', '/api/v1/auth/Odd%20Path'), 200),
      ).toBe('/api/v1/auth/*');
      expect(debugPath(request(undefined, '/wp-admin/x.php?a=b'), 404)).toBe(
        '(unmatched)',
      );
    });
  });

  it('names the user, device and admin key', () => {
    const line = debugLine(
      'ENGINE',
      request('/api/v1/engine/x', '/api/v1/engine/x', {}, {
        user: { id: 'u-1' },
        devicePeer: { deviceId: 'd-1' },
      } as unknown as Partial<FastifyRequest>),
      403,
      12.4,
    );
    expect(line).toBe(
      'ENGINE GET /api/v1/engine/x 403 12ms user=u-1 device=d-1',
    );
    expect(
      debugLine(
        'MAIN',
        request(
          '/api/v1/admin/metrics',
          '/api/v1/admin/metrics',
          {},
          {
            adminKeyId: 'k-1',
          },
        ),
        200,
        3,
      ),
    ).toBe('MAIN GET /api/v1/admin/metrics 200 3ms key=k-1');
    expect(debugLine('MAIN', request('/api/v1', '/api/v1'), 200, 1)).toBe(
      'MAIN GET /api/v1 200 1ms anonymous',
    );
  });

  it('prints only while the window is open', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const hook = debugRequestHook('MAIN');
    const reply = { statusCode: 200, elapsedTime: 5 } as FastifyReply;
    const req = request('/api/v1/health', '/api/v1/health');

    await hook(req, reply);
    expect(log).not.toHaveBeenCalled();

    setDebugWindow({ until: Date.now() + 60_000, enabledByUserId: 'm-1' });
    expect(debugOn()).toBe(true);
    await hook(req, reply);
    expect(log).toHaveBeenCalledWith(
      'MAIN GET /api/v1/health 200 5ms anonymous',
    );

    // Past its end it stops on its own, even with nothing refreshing it.
    log.mockClear();
    setDebugWindow({ until: Date.now() - 1, enabledByUserId: 'm-1' });
    await hook(req, reply);
    expect(log).not.toHaveBeenCalled();
  });
});
