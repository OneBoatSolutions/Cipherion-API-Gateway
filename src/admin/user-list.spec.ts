const { user, session, project, device, paid, free } = vi.hoisted(() => ({
  user: { findMany: vi.fn(), count: vi.fn() },
  session: { groupBy: vi.fn() },
  project: { groupBy: vi.fn() },
  device: { groupBy: vi.fn() },
  paid: vi.fn(),
  free: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: { user, session } }));
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: { project, device },
}));
vi.mock('../billing/paid-plan.js', () => ({
  FREE_PLAN_CODE: 'free',
  paidTiers: paid,
  freePlan: free,
}));

import { BadRequestException } from '@nestjs/common';
import { setMasterEmails } from '../cipseq/plan-limits.js';
import {
  decodeCursor,
  encodeCursor,
  filterWhere,
  listUsers,
} from './user-list.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const row = (id: string, email: string, extra: object = {}) => ({
  id,
  name: `User ${id}`,
  email,
  emailVerified: true,
  createdAt: new Date(`2026-12-0${id.length}T00:00:00Z`),
  accountProfile: null,
  ...extra,
});

describe('user list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMasterEmails([]);
    user.count.mockResolvedValue(0);
    user.findMany.mockResolvedValue([]);
    session.groupBy.mockResolvedValue([]);
    project.groupBy.mockResolvedValue([]);
    device.groupBy.mockResolvedValue([]);
    paid.mockResolvedValue(new Map());
    free.mockResolvedValue({ name: 'Free', limits: {} });
  });

  describe('cursor', () => {
    it('round-trips, and refuses rubbish or another sort', () => {
      const raw = encodeCursor({ s: 'name', o: 'asc', v: 'Ada', id: 'u1' });
      expect(decodeCursor(raw, 'name', 'asc')).toEqual({
        s: 'name',
        o: 'asc',
        v: 'Ada',
        id: 'u1',
      });
      expect(() => decodeCursor(raw, 'name', 'desc')).toThrow(
        BadRequestException,
      );
      expect(() => decodeCursor('not-a-cursor', 'name', 'asc')).toThrow(
        BadRequestException,
      );
      const badDate = encodeCursor({
        s: 'createdAt',
        o: 'desc',
        v: 'yesterday',
        id: 'u1',
      });
      expect(() => decodeCursor(badDate, 'createdAt', 'desc')).toThrow(
        BadRequestException,
      );
    });
  });

  describe('filters', () => {
    it('searches name and email as typed, wildcards included, and an exact id', async () => {
      expect(await filterWhere({ q: ' 50%_off ' }, NOW)).toEqual({
        AND: [
          {
            OR: [
              { name: { contains: '50\\%\\_off', mode: 'insensitive' } },
              { email: { contains: '50\\%\\_off', mode: 'insensitive' } },
              { id: '50%_off' },
            ],
          },
        ],
      });
    });

    it('filters by verified and account type', async () => {
      expect(
        await filterWhere({ verified: false, accountType: 'NONE' }, NOW),
      ).toEqual({
        AND: [{ emailVerified: false }, { accountProfile: { is: null } }],
      });
      expect(await filterWhere({ accountType: 'COMPANY' }, NOW)).toEqual({
        AND: [{ accountProfile: { is: { accountType: 'COMPANY' } } }],
      });
    });

    it('filters by plan: masters, a tier without masters, and free as everyone else', async () => {
      setMasterEmails(['boss@cipherion.test']);
      paid.mockResolvedValue(
        new Map([
          ['u-pro', { code: 'pro', name: 'Pro' }],
          ['u-team', { code: 'team', name: 'Team' }],
        ]),
      );
      const master = {
        emailVerified: true,
        email: { in: ['boss@cipherion.test'], mode: 'insensitive' },
      };

      expect(await filterWhere({ plan: 'master' }, NOW)).toEqual({
        AND: [master],
      });
      expect(await filterWhere({ plan: 'pro' }, NOW)).toEqual({
        AND: [{ AND: [{ NOT: master }, { id: { in: ['u-pro'] } }] }],
      });
      expect(await filterWhere({ plan: 'free' }, NOW)).toEqual({
        AND: [
          { AND: [{ NOT: master }, { id: { notIn: ['u-pro', 'u-team'] } }] },
        ],
      });
      expect(await filterWhere({ plan: 'gone' }, NOW)).toEqual({
        AND: [{ AND: [{ NOT: master }, { id: { in: [] } }] }],
      });
    });

    it('matches nobody for master when there are no masters', async () => {
      expect(await filterWhere({ plan: 'master' }, NOW)).toEqual({
        AND: [{ id: { in: [] } }],
      });
    });
  });

  describe('listUsers', () => {
    it('builds summary rows, with the total and a cursor when there is more', async () => {
      setMasterEmails(['boss@cipherion.test']);
      user.findMany.mockResolvedValue([
        row('a', 'boss@cipherion.test'),
        row('bb', 'pro@cipherion.test', {
          accountProfile: { accountType: 'COMPANY', companyName: 'Acme' },
        }),
        row('ccc', 'more@cipherion.test'),
      ]);
      user.count.mockResolvedValue(3);
      paid.mockResolvedValue(new Map([['bb', { code: 'pro', name: 'Pro' }]]));
      const signedIn = new Date('2026-12-15T08:00:00Z');
      session.groupBy.mockResolvedValue([
        { userId: 'bb', _max: { createdAt: signedIn } },
      ]);
      project.groupBy.mockResolvedValue([
        { adminUserId: 'bb', _count: { _all: 2 } },
      ]);
      device.groupBy.mockResolvedValue([{ userId: 'a', _count: { _all: 1 } }]);

      const result = await listUsers({ limit: 2 }, NOW);

      expect(user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 3,
        }),
      );
      expect(paid).toHaveBeenCalledWith(NOW, ['a', 'bb']);
      expect(result.total).toBe(3);
      expect(result.users).toEqual([
        expect.objectContaining({
          id: 'a',
          master: true,
          plan: { code: 'master', name: 'Master' },
          accountType: null,
          devices: 1,
          projectsAdministered: 0,
          lastSignInAt: null,
        }),
        expect.objectContaining({
          id: 'bb',
          master: false,
          plan: { code: 'pro', name: 'Pro' },
          accountType: 'COMPANY',
          companyName: 'Acme',
          devices: 0,
          projectsAdministered: 2,
          lastSignInAt: signedIn,
        }),
      ]);
      expect(JSON.stringify(result)).not.toMatch(/phone/i);
      expect(decodeCursor(result.nextCursor!, 'createdAt', 'desc')).toEqual({
        s: 'createdAt',
        o: 'desc',
        v: row('bb', '').createdAt.toISOString(),
        id: 'bb',
      });
    });

    it('continues after a cursor, without counting again, and ends with no cursor', async () => {
      user.findMany.mockResolvedValue([row('ccc', 'more@cipherion.test')]);
      const cursor = encodeCursor({
        s: 'name',
        o: 'asc',
        v: 'User bb',
        id: 'bb',
      });

      const result = await listUsers({ sort: 'name', cursor }, NOW);

      expect(user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              { AND: [] },
              {
                OR: [
                  { name: { gt: 'User bb' } },
                  { name: 'User bb', id: { gt: 'bb' } },
                ],
              },
            ],
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: 26,
        }),
      );
      expect(user.count).not.toHaveBeenCalled();
      expect(result.total).toBeNull();
      expect(result.nextCursor).toBeNull();
      expect(result.users[0].plan).toEqual({ code: 'free', name: 'Free' });
    });

    it('reads nothing else for an empty page', async () => {
      const result = await listUsers({ q: 'nobody' }, NOW);

      expect(result).toEqual({ users: [], nextCursor: null, total: 0 });
      expect(session.groupBy).not.toHaveBeenCalled();
      expect(paid).not.toHaveBeenCalled();
    });
  });
});
