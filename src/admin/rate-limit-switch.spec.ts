const {
  redisGet,
  redisSet,
  redisDel,
  audit,
  send,
  keyOwner,
  findMasters,
  findUser,
} = vi.hoisted(() => ({
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  redisDel: vi.fn(),
  audit: vi.fn(),
  send: vi.fn(),
  keyOwner: vi.fn(),
  findMasters: vi.fn(),
  findUser: vi.fn(),
}));
vi.mock('../lib/redis.js', () => ({
  redis: { get: redisGet, set: redisSet, del: redisDel },
}));
vi.mock('../lib/prisma.js', () => ({
  prisma: { user: { findUnique: findUser } },
}));
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: { auditEvent: { create: audit } },
}));
vi.mock('../lib/mailer.js', () => ({
  mailer: { send: (...args: unknown[]) => send(...args) },
}));
vi.mock('../master/admin-keys.js', () => ({
  adminKeyOwner: keyOwner,
  findMasterAccounts: findMasters,
}));

import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { limitsLifted, setLiftWindow } from '../lib/limits-lifted.js';
import {
  LIFT_KEY,
  loadRateLimitSwitch,
  rateLimitSwitchState,
  setRateLimitSwitch,
  startRateLimitSwitch,
  stopRateLimitSwitch,
} from './rate-limit-switch.js';

const BOSS = { id: 'master-1', name: 'Boss', email: 'boss@cipherion.test' };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const stored = (until: number) =>
  JSON.stringify({ until, liftedByUserId: 'master-2', keyId: 'key-2' });

describe('rate limit switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setLiftWindow(null);
    process.env.RATE_LIMIT_BYPASS_ALLOWED = 'true';
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue('OK');
    redisDel.mockResolvedValue(1);
    audit.mockResolvedValue({});
    findMasters.mockResolvedValue([BOSS]);
    findUser.mockResolvedValue({ name: 'Boss', email: BOSS.email });
    keyOwner.mockResolvedValue({
      name: 'Load tests',
      createdByUserId: 'master-1',
    });
  });
  afterEach(() => {
    stopRateLimitSwitch();
    delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
    vi.useRealTimers();
  });

  it('refuses on a server that does not allow it, and changes nothing', async () => {
    delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
    await expect(setRateLimitSwitch('key-1', true, 10)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(redisSet).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(rateLimitSwitchState()).toMatchObject({
      allowed: false,
      lifted: false,
    });
  });

  it('lifts for the minutes asked, with a TTL, audited and emailed', async () => {
    const state = await setRateLimitSwitch('key-1', true, 10);
    expect(state).toMatchObject({
      allowed: true,
      lifted: true,
      liftedByUserId: 'master-1',
      liftedWithKeyId: 'key-1',
    });
    expect(state.until!.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(redisSet).toHaveBeenCalledWith(
      LIFT_KEY,
      expect.any(String),
      'PX',
      600_000,
    );
    expect(limitsLifted()).toBe(true);
    expect(audit).toHaveBeenCalledWith({
      data: {
        userId: 'master-1',
        action: 'rate_limits.lifted',
        projectId: null,
        metadata: {
          until: state.until!.toISOString(),
          keyId: 'key-1',
          keyName: 'Load tests',
        },
      },
    });
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].subject).toBe(
      'Cipherion rate limits were lifted',
    );
  });

  it('a lift while already lifted moves the end time and is audited, but emails no one', async () => {
    redisGet.mockResolvedValue(stored(Date.now() + 60_000));
    const state = await setRateLimitSwitch('key-1', true, 30);
    expect(state.until!.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(redisSet).toHaveBeenCalledWith(
      LIFT_KEY,
      expect.any(String),
      'PX',
      1_800_000,
    );
    expect(audit.mock.calls[0][0].data.action).toBe('rate_limits.lifted');
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('answers 503 when Redis cannot be read before a lift', async () => {
    redisGet.mockRejectedValue(new Error('down'));
    await expect(setRateLimitSwitch('key-1', true)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(redisSet).not.toHaveBeenCalled();
    expect(limitsLifted()).toBe(false);
  });

  it('restores, and restoring again records nothing', async () => {
    await setRateLimitSwitch('key-1', true);
    audit.mockClear();
    const restored = await setRateLimitSwitch('key-1', false);
    expect(restored.lifted).toBe(false);
    expect(limitsLifted()).toBe(false);
    expect(redisDel).toHaveBeenCalledWith(LIFT_KEY);
    expect(audit.mock.calls[0][0].data.action).toBe('rate_limits.restored');

    audit.mockClear();
    redisDel.mockResolvedValue(0);
    await setRateLimitSwitch('key-1', false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('answers 503 when Redis is down, and changes nothing', async () => {
    redisSet.mockRejectedValue(new Error('down'));
    await expect(setRateLimitSwitch('key-1', true)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(limitsLifted()).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('picks up what another instance set, only where allowed', async () => {
    redisGet.mockResolvedValue(stored(Date.now() + 60_000));
    await loadRateLimitSwitch();
    expect(rateLimitSwitchState()).toMatchObject({
      lifted: true,
      liftedByUserId: 'master-2',
    });

    // A shared Redis never lifts the limits on a server that doesn't allow it.
    delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
    redisGet.mockClear();
    await loadRateLimitSwitch();
    expect(redisGet).not.toHaveBeenCalled();
    expect(limitsLifted()).toBe(false);
  });

  it('never lifts where not allowed, even with a window set', () => {
    setLiftWindow({
      until: Date.now() + 60_000,
      liftedByUserId: 'master-2',
      keyId: 'key-2',
    });
    expect(limitsLifted()).toBe(true);
    delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
    expect(limitsLifted()).toBe(false);
  });

  it('keeps the last state while Redis is down, but still ends on time', async () => {
    vi.useFakeTimers();
    redisGet.mockResolvedValue(stored(Date.now() + 8000));
    await startRateLimitSwitch();
    expect(limitsLifted()).toBe(true);

    redisGet.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(limitsLifted()).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(limitsLifted()).toBe(false);
  });
});
