const { masterAccount, users, audit, send, keyOwner } = vi.hoisted(() => ({
  masterAccount: {
    count: vi.fn(),
    createMany: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  users: { findMany: vi.fn() },
  audit: vi.fn(),
  send: vi.fn(),
  keyOwner: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({
  prisma: { masterAccount, user: users },
}));
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: { auditEvent: { create: audit } },
}));
vi.mock('../lib/mailer.js', () => ({
  mailer: { send: (...args: unknown[]) => send(...args) },
}));
vi.mock('./admin-keys.js', async (original) => ({
  ...(await original<typeof import('./admin-keys.js')>()),
  adminKeyOwner: keyOwner,
}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  isMaster,
  masterEmails,
  setMasterEmails,
} from '../cipseq/plan-limits.js';
import {
  addMasterAccount,
  listMasterAccounts,
  loadMasterAccounts,
  removeMasterAccount,
  seedMasterAccounts,
  startMasterAccounts,
  stopMasterAccounts,
} from './master-accounts.js';

const KEY = { name: 'Dashboard', createdByUserId: 'master-1' };
const BOSS = { id: 'master-1', name: 'Boss', email: 'boss@cipherion.test' };
const verified = (email: string) => ({ email, emailVerified: true });
const row = (email: string, addedByUserId: string | null = null) => ({
  email,
  addedAt: new Date('2026-12-16T10:00:00Z'),
  addedByUserId,
});

// The table, for the mocked queries.
let rows: ReturnType<typeof row>[];

describe('master accounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMasterEmails([]);
    rows = [];
    keyOwner.mockResolvedValue(KEY);
    audit.mockResolvedValue({});
    masterAccount.count.mockImplementation(async () => rows.length);
    masterAccount.findMany.mockImplementation(async () => rows);
    masterAccount.createMany.mockImplementation(
      async ({
        data,
      }: {
        data: { email: string; addedByUserId?: string }[];
      }) => {
        let count = 0;
        for (const added of data) {
          if (!rows.some(({ email }) => email === added.email)) {
            rows.push(row(added.email, added.addedByUserId ?? null));
            count += 1;
          }
        }
        return { count };
      },
    );
    masterAccount.deleteMany.mockImplementation(
      async ({ where }: { where: { email: string } }) => {
        const before = rows.length;
        rows = rows.filter(({ email }) => email !== where.email);
        return { count: before - rows.length };
      },
    );
    users.findMany.mockResolvedValue([{ ...BOSS, emailVerified: true }]);
  });

  afterEach(() => {
    stopMasterAccounts();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    setMasterEmails([]);
  });

  describe('the seed', () => {
    it('fills an empty table from MASTER_EMAILS, in lower case and once each', async () => {
      vi.stubEnv(
        'MASTER_EMAILS',
        'Boss@Cipherion.test, ops@cipherion.test,boss@cipherion.test',
      );
      await seedMasterAccounts();
      expect(rows.map(({ email }) => email)).toEqual([
        'boss@cipherion.test',
        'ops@cipherion.test',
      ]);
    });

    it('does nothing once the table has a row, so a removed master stays removed', async () => {
      rows = [row('ops@cipherion.test')];
      vi.stubEnv('MASTER_EMAILS', 'boss@cipherion.test');
      await seedMasterAccounts();
      expect(masterAccount.createMany).not.toHaveBeenCalled();
    });

    it('does nothing without MASTER_EMAILS', async () => {
      vi.stubEnv('MASTER_EMAILS', '');
      await seedMasterAccounts();
      expect(masterAccount.count).not.toHaveBeenCalled();
    });
  });

  describe('the list in memory', () => {
    it('is loaded from the table, and only a verified address counts', async () => {
      rows = [row('boss@cipherion.test')];
      await loadMasterAccounts();
      expect(isMaster(verified('Boss@Cipherion.test'))).toBe(true);
      expect(
        isMaster({ email: 'boss@cipherion.test', emailVerified: false }),
      ).toBe(false);
    });

    it('is refreshed every 30 seconds, and kept when a refresh fails', async () => {
      vi.useFakeTimers();
      vi.stubEnv('MASTER_EMAILS', '');
      rows = [row('boss@cipherion.test')];
      await startMasterAccounts();
      expect(isMaster(verified('boss@cipherion.test'))).toBe(true);

      rows = [row('ops@cipherion.test')];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(isMaster(verified('boss@cipherion.test'))).toBe(false);
      expect(isMaster(verified('ops@cipherion.test'))).toBe(true);

      masterAccount.findMany.mockRejectedValueOnce(new Error('down'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(isMaster(verified('ops@cipherion.test'))).toBe(true);
    });

    it('keeps the same set when nothing changed, so cached masters stay cached', () => {
      setMasterEmails(['boss@cipherion.test']);
      const before = masterEmails();
      setMasterEmails(['Boss@Cipherion.test ']);
      expect(masterEmails()).toBe(before);
    });
  });

  describe('adding and removing', () => {
    it('adds a master, takes effect at once, audits and emails every master', async () => {
      const added = await addMasterAccount('key-1', ' Boss@Cipherion.test ');

      expect(added).toEqual({
        email: 'boss@cipherion.test',
        accountId: 'master-1',
        name: 'Boss',
        verified: true,
        addedAt: expect.any(Date),
        addedByUserId: 'master-1',
      });
      expect(isMaster(verified('boss@cipherion.test'))).toBe(true);
      expect(audit).toHaveBeenCalledWith({
        data: {
          userId: 'master-1',
          action: 'master.added',
          projectId: null,
          metadata: {
            email: 'boss@cipherion.test',
            keyId: 'key-1',
            keyName: 'Dashboard',
          },
        },
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0][0]).toMatchObject({
        to: 'boss@cipherion.test',
        subject: 'A Cipherion master account was added',
      });
    });

    it('refuses an address that is already a master', async () => {
      await addMasterAccount('key-1', 'boss@cipherion.test');
      await expect(
        addMasterAccount('key-1', 'BOSS@cipherion.test'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('removes a master, telling the one removed too', async () => {
      await addMasterAccount('key-1', 'boss@cipherion.test');
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      send.mockClear();

      await removeMasterAccount('key-1', 'Boss@cipherion.test');

      expect(isMaster(verified('boss@cipherion.test'))).toBe(false);
      expect(audit).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ action: 'master.removed' }),
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0][0]).toMatchObject({
        to: 'boss@cipherion.test',
        subject: 'A Cipherion master account was removed',
      });
    });

    it('answers 404 for an address that is not a master', async () => {
      await expect(
        removeMasterAccount('key-1', 'nobody@cipherion.test'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit).not.toHaveBeenCalled();
    });

    it('keeps the change when the audit row cannot be written', async () => {
      audit.mockRejectedValue(new Error('down'));
      await expect(
        addMasterAccount('key-1', 'boss@cipherion.test'),
      ).resolves.toMatchObject({ email: 'boss@cipherion.test' });
    });
  });

  it('lists each master with its account, if any', async () => {
    rows = [row('boss@cipherion.test'), row('new@cipherion.test', 'master-1')];
    await expect(listMasterAccounts()).resolves.toEqual([
      expect.objectContaining({
        email: 'boss@cipherion.test',
        accountId: 'master-1',
        verified: true,
      }),
      expect.objectContaining({
        email: 'new@cipherion.test',
        accountId: null,
        name: null,
        verified: false,
      }),
    ]);
  });
});
