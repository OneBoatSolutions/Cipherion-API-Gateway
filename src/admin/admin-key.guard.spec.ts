const findAdminKey = vi.fn();
vi.mock('../master/admin-keys.js', () => ({
  findAdminKey: (key: string) => findAdminKey(key),
}));
const enforceLimit = vi.fn();
vi.mock('../lib/rate-limit.js', () => ({
  enforceLimit: (...args: unknown[]) => enforceLimit(...args),
  RATE_LIMITS: { adminKeyRequestsPerMinute: 30 },
}));

import {
  type ExecutionContext,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AdminKeyGuard } from './admin-key.guard.js';

const contextFor = (authorization?: string) => {
  const request: { headers: Record<string, string>; adminKeyId?: string } = {
    headers: authorization ? { authorization } : {},
  };
  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ header: vi.fn() }),
    }),
  } as unknown as ExecutionContext;
  return { context, request };
};

describe('AdminKeyGuard', () => {
  const guard = new AdminKeyGuard();

  beforeEach(() => {
    vi.clearAllMocks();
    enforceLimit.mockResolvedValue(undefined);
  });

  it.each([undefined, 'Basic abc', 'Bearer', 'Bearer a b'])(
    'answers 404 to the header %s',
    async (header) => {
      await expect(
        guard.canActivate(contextFor(header).context),
      ).rejects.toThrow(NotFoundException);
      expect(findAdminKey).not.toHaveBeenCalled();
    },
  );

  it('answers 404 to a wrong or revoked key', async () => {
    findAdminKey.mockResolvedValue(null);
    await expect(
      guard.canActivate(contextFor('Bearer cip_admin_x').context),
    ).rejects.toThrow(NotFoundException);
    expect(enforceLimit).not.toHaveBeenCalled();
  });

  it('lets a valid key through, limited per key', async () => {
    findAdminKey.mockResolvedValue('key-1');
    const { context, request } = contextFor('Bearer cip_admin_x');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.adminKeyId).toBe('key-1');
    expect(enforceLimit.mock.calls[0].slice(0, 2)).toEqual([
      'ratelimit:admin-key:key-1',
      30,
    ]);
  });

  it('answers 503 when the key store is down', async () => {
    findAdminKey.mockRejectedValue(new Error('down'));
    await expect(
      guard.canActivate(contextFor('Bearer cip_admin_x').context),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
