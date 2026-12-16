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
vi.mock('./admin-keys.js', () => ({
  adminKeyOwner: keyOwner,
  findMasterAccounts: findMasters,
}));

import { ServiceUnavailableException } from '@nestjs/common';
import { debugOn, setDebugWindow } from '../lib/debug-requests.js';
import {
  DEBUG_KEY,
  debugModeState,
  loadDebugMode,
  setDebugMode,
  startDebugMode,
  stopDebugMode,
} from './debug-mode.js';

const BOSS = { id: 'master-1', name: 'Boss', email: 'boss@cipherion.test' };
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('debug mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDebugWindow(null);
    redisSet.mockResolvedValue('OK');
    redisDel.mockResolvedValue(1);
    audit.mockResolvedValue({});
    findMasters.mockResolvedValue([BOSS]);
    findUser.mockResolvedValue({ name: 'Boss', email: BOSS.email });
    keyOwner.mockResolvedValue({
      name: 'Dashboard',
      createdByUserId: 'master-1',
    });
  });
  afterEach(() => {
    stopDebugMode();
    vi.useRealTimers();
  });

  it('turns on for the minutes asked, with a TTL, audited and emailed', async () => {
    const state = await setDebugMode(
      { kind: 'master', userId: 'master-1' },
      true,
      10,
    );
    expect(state.enabled).toBe(true);
    expect(state.enabledByUserId).toBe('master-1');
    expect(state.enabledWithKeyId).toBeNull();
    expect(state.until!.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(redisSet).toHaveBeenCalledWith(
      DEBUG_KEY,
      expect.any(String),
      'PX',
      600_000,
    );
    expect(debugOn()).toBe(true);
    expect(audit).toHaveBeenCalledWith({
      data: {
        userId: 'master-1',
        action: 'debug.enabled',
        projectId: null,
        metadata: { until: state.until!.toISOString() },
      },
    });
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].subject).toBe(
      'Cipherion debug mode was turned on',
    );
  });

  it('with an admin key, is recorded under the key owner', async () => {
    const state = await setDebugMode({ kind: 'key', keyId: 'key-1' }, true);
    expect(state.enabledWithKeyId).toBe('key-1');
    expect(audit.mock.calls[0][0].data).toMatchObject({
      userId: 'master-1',
      metadata: { keyId: 'key-1', keyName: 'Dashboard' },
    });
  });

  it('turns off, and turning it off again records nothing', async () => {
    await setDebugMode({ kind: 'master', userId: 'master-1' }, true);
    audit.mockClear();
    const off = await setDebugMode(
      { kind: 'master', userId: 'master-1' },
      false,
    );
    expect(off.enabled).toBe(false);
    expect(redisDel).toHaveBeenCalledWith(DEBUG_KEY);
    expect(audit.mock.calls[0][0].data.action).toBe('debug.disabled');

    audit.mockClear();
    redisDel.mockResolvedValue(0);
    await setDebugMode({ kind: 'master', userId: 'master-1' }, false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('answers 503 when Redis is down, and changes nothing', async () => {
    redisSet.mockRejectedValue(new Error('down'));
    await expect(
      setDebugMode({ kind: 'master', userId: 'master-1' }, true),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(debugOn()).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });

  it('a failed audit write is logged, not thrown', async () => {
    audit.mockRejectedValue(new Error('db'));
    await expect(
      setDebugMode({ kind: 'master', userId: 'master-1' }, true),
    ).resolves.toMatchObject({ enabled: true });
  });

  it('picks up what another instance set, and ignores rubbish', async () => {
    redisGet.mockResolvedValue(
      JSON.stringify({
        until: Date.now() + 60_000,
        enabledByUserId: 'master-2',
      }),
    );
    await loadDebugMode();
    expect(debugModeState()).toMatchObject({
      enabled: true,
      enabledByUserId: 'master-2',
    });

    redisGet.mockResolvedValue('not json');
    await loadDebugMode();
    expect(debugOn()).toBe(false);
  });

  it('keeps the last state while Redis is down, but still ends on time', async () => {
    vi.useFakeTimers();
    redisGet.mockResolvedValue(
      JSON.stringify({ until: Date.now() + 8000, enabledByUserId: 'master-2' }),
    );
    await startDebugMode();
    expect(debugOn()).toBe(true);

    redisGet.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(debugOn()).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(debugOn()).toBe(false);
  });

  it('a failed first read leaves it off without stopping startup', async () => {
    redisGet.mockRejectedValue(new Error('down'));
    await expect(startDebugMode()).resolves.toBeUndefined();
    expect(debugOn()).toBe(false);
  });
});
