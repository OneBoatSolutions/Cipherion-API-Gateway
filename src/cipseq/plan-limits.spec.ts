import { ForbiddenException } from '@nestjs/common';
import {
  assertDeviceAllowed,
  assertGroupAllowed,
  assertPersonAllowed,
  assertProjectAllowed,
  isMaster,
  isMasterUserId,
  planLimitsFor,
  resetMasterCache,
  setMasterEmails,
  usageRefusal,
} from './plan-limits.js';
import { clearRecentOperations } from './recent-operations.js';

const mocks = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  project: { count: vi.fn() },
  group: { count: vi.fn() },
  groupMember: { count: vi.fn(), findMany: vi.fn() },
  groupInvitation: { count: vi.fn(), findMany: vi.fn() },
  device: { count: vi.fn() },
  envelopeDelivery: { count: vi.fn(), groupBy: vi.fn() },
  user: { findUnique: vi.fn(), findMany: vi.fn() },
}));

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: mocks }));
vi.mock('../lib/prisma.js', () => ({ prisma: { user: mocks.user } }));
const billing = vi.hoisted(() => ({
  paidPlanFor: vi.fn(),
  freePlan: vi.fn(),
  FREE_PLAN_CODE: 'free',
}));
vi.mock('../billing/paid-plan.js', () => billing);

// The free plan row's limits (src/billing/paid-plan.ts), at the defaults.
const FREE_LIMITS = {
  projects: 1,
  groupsPerProject: 2,
  peoplePerGroup: 3,
  devices: 1,
  encryptionsPerMonth: 500,
  decryptionsPerMonth: 500,
};
const freePlan = (limits: Partial<Record<string, number | null>> = {}) => ({
  name: 'Free',
  limits: { ...FREE_LIMITS, ...limits },
});

const PERIOD_END = new Date('2027-01-15T00:00:00.000Z');
const pro = (limits: Partial<Record<string, number | null>> = {}) => ({
  code: 'pro',
  name: 'Pro',
  limits: {
    projects: 10,
    groupsPerProject: 20,
    peoplePerGroup: 50,
    devices: 5,
    encryptionsPerMonth: null,
    decryptionsPerMonth: null,
    ...limits,
  },
  status: 'ACTIVE',
  currentPeriodEnd: PERIOD_END,
  cancelAtPeriodEnd: false,
});

const MASTERS = ['Boss@Cipherion.test', ' ops@cipherion.test'];
const master = {
  id: 'master-1',
  email: 'boss@cipherion.test',
  emailVerified: true,
};
const user = { id: 'user-1', email: 'ada@cipherion.test', emailVerified: true };
const invitee = { email: 'bob@cipherion.test' };
// The mocked models stand in for a transaction client.
const tx = mocks as never;

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ForbiddenException);
  return (error as ForbiddenException).getResponse();
};

describe('plan limits', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setMasterEmails(MASTERS);
    resetMasterCache();
    billing.paidPlanFor.mockResolvedValue(null);
    billing.freePlan.mockResolvedValue(freePlan());
  });

  afterAll(() => {
    setMasterEmails([]);
  });

  describe('the free plan', () => {
    it("uses the free plan row's limits, and names it in lower case", async () => {
      billing.freePlan.mockResolvedValue(freePlan({ projects: 4 }));
      mocks.project.count.mockResolvedValue(4);
      await expect(refusal(assertProjectAllowed(user))).resolves.toMatchObject({
        max: 4,
        message: 'The free plan allows 4 projects',
      });
    });

    it('is unlimited where its row says null', async () => {
      billing.freePlan.mockResolvedValue(freePlan({ devices: null }));
      await assertDeviceAllowed(user, 'dvc_new', tx);
      expect(mocks.device.count).not.toHaveBeenCalled();
    });
  });

  describe('isMaster', () => {
    it('matches any verified master email in the list, ignoring case and spaces', () => {
      expect(isMaster(master)).toBe(true);
      expect(isMaster({ ...user, email: 'Ops@Cipherion.test' })).toBe(true);
      expect(isMaster(user)).toBe(false);
    });

    it('ignores an unverified address', () => {
      expect(isMaster({ ...master, emailVerified: false })).toBe(false);
    });

    it('has no master when the list is empty', () => {
      setMasterEmails([]);
      expect(isMaster(master)).toBe(false);
    });
  });

  describe('isMasterUserId', () => {
    it('looks a user up by id and remembers a master', async () => {
      mocks.user.findUnique.mockResolvedValue(master);

      await expect(isMasterUserId(master.id)).resolves.toBe(true);
      await expect(isMasterUserId(master.id)).resolves.toBe(true);
      expect(mocks.user.findUnique).toHaveBeenCalledTimes(1);
      expect(mocks.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: master.id } }),
      );
    });

    it('looks anyone else up again, in case they become a master', async () => {
      mocks.user.findUnique.mockResolvedValue(user);

      await expect(isMasterUserId(user.id)).resolves.toBe(false);
      await expect(isMasterUserId(user.id)).resolves.toBe(false);
      expect(mocks.user.findUnique).toHaveBeenCalledTimes(2);
    });

    it('forgets remembered masters when the list changes', async () => {
      mocks.user.findUnique.mockResolvedValue(master);
      await isMasterUserId(master.id);

      setMasterEmails(['ops@cipherion.test']);
      await expect(isMasterUserId(master.id)).resolves.toBe(false);
    });

    it('never looks anything up when the list is empty', async () => {
      setMasterEmails([]);
      await expect(isMasterUserId(master.id)).resolves.toBe(false);
      expect(mocks.user.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('assertProjectAllowed', () => {
    it('allows a project below the limit', async () => {
      mocks.project.count.mockResolvedValue(0);
      await expect(assertProjectAllowed(user)).resolves.toBeUndefined();
      expect(mocks.project.count).toHaveBeenCalledWith({
        where: { adminUserId: user.id, archivedAt: null },
      });
    });

    it('refuses at the limit with PLAN_LIMIT_REACHED', async () => {
      mocks.project.count.mockResolvedValue(1);
      await expect(refusal(assertProjectAllowed(user))).resolves.toEqual({
        statusCode: 403,
        error: 'Forbidden',
        code: 'PLAN_LIMIT_REACHED',
        limit: 'projects',
        max: 1,
        message: 'The free plan allows 1 project',
      });
    });

    it('takes the user lock first inside a transaction', async () => {
      mocks.project.count.mockResolvedValue(0);
      await assertProjectAllowed(user, tx);
      expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mocks.$executeRaw.mock.calls[0]).toContain(`plan:user:${user.id}`);
      expect(mocks.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.project.count.mock.invocationCallOrder[0],
      );
    });

    it('never limits the master', async () => {
      await assertProjectAllowed(master, tx);
      expect(mocks.project.count).not.toHaveBeenCalled();
      expect(mocks.$executeRaw).not.toHaveBeenCalled();
    });

    it("uses a paid tier's limit and names the tier", async () => {
      billing.paidPlanFor.mockResolvedValue(pro());
      mocks.project.count.mockResolvedValue(9);
      await expect(assertProjectAllowed(user)).resolves.toBeUndefined();

      mocks.project.count.mockResolvedValue(10);
      await expect(refusal(assertProjectAllowed(user))).resolves.toMatchObject({
        code: 'PLAN_LIMIT_REACHED',
        limit: 'projects',
        max: 10,
        message: 'The Pro plan allows 10 projects',
      });
      expect(billing.paidPlanFor).toHaveBeenCalledWith(
        user.id,
        expect.any(Date),
      );
    });

    it('counts nothing when the tier is unlimited', async () => {
      billing.paidPlanFor.mockResolvedValue(pro({ projects: null }));
      await assertProjectAllowed(user, tx);
      expect(mocks.project.count).not.toHaveBeenCalled();
      expect(mocks.$executeRaw).not.toHaveBeenCalled();
    });
  });

  describe('assertGroupAllowed', () => {
    const project = { id: 'project-1', adminUserId: user.id };

    it('counts live groups in the project', async () => {
      mocks.group.count.mockResolvedValue(2);
      const body = await refusal(assertGroupAllowed(project));
      expect(body).toMatchObject({ limit: 'groupsPerProject', max: 2 });
      expect(mocks.group.count).toHaveBeenCalledWith({
        where: { projectId: project.id, archivedAt: null },
      });
    });

    it("never limits the master's projects", async () => {
      mocks.user.findUnique.mockResolvedValue(master);
      await assertGroupAllowed({ ...project, adminUserId: master.id });
      expect(mocks.group.count).not.toHaveBeenCalled();
    });

    it("follows the project admin's tier", async () => {
      mocks.user.findUnique.mockResolvedValue(user);
      billing.paidPlanFor.mockResolvedValue(pro());
      mocks.group.count.mockResolvedValue(2);
      await expect(assertGroupAllowed(project)).resolves.toBeUndefined();
      expect(billing.paidPlanFor).toHaveBeenCalledWith(
        project.adminUserId,
        expect.any(Date),
      );
    });
  });

  describe('assertPersonAllowed', () => {
    it('counts members besides the admin plus open invitations', async () => {
      mocks.groupMember.count.mockResolvedValue(2);
      mocks.groupInvitation.count.mockResolvedValue(1);

      const body = await refusal(
        assertPersonAllowed('group-1', user.id, invitee),
      );

      expect(body).toMatchObject({ limit: 'peoplePerGroup', max: 3 });
      expect(mocks.groupMember.count).toHaveBeenCalledWith({
        where: { groupId: 'group-1', role: { not: 'ADMIN' } },
      });
      expect(mocks.groupInvitation.count).toHaveBeenCalledWith({
        where: {
          groupId: 'group-1',
          status: { in: ['PENDING_APPROVAL', 'PENDING_ACCEPTANCE'] },
        },
      });
    });

    it('leaves out the invitation being accepted', async () => {
      mocks.groupMember.count.mockResolvedValue(2);
      mocks.groupInvitation.count.mockResolvedValue(0);

      await expect(
        assertPersonAllowed('group-1', user.id, invitee, tx, 'invitation-1'),
      ).resolves.toBeUndefined();
      expect(mocks.groupInvitation.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: { not: 'invitation-1' } }),
      });
      expect(mocks.$executeRaw.mock.calls[0]).toContain('plan:group:group-1');
    });

    describe('on a company plan', () => {
      // The admin, one member, and an invitation to an address with no account.
      const company = (seats: number) => ({
        ...pro({ peoplePerGroup: null }),
        seats,
      });
      beforeEach(() => {
        mocks.groupMember.findMany.mockResolvedValue([
          { userId: user.id },
          { userId: 'member-1' },
        ]);
        mocks.groupInvitation.findMany.mockResolvedValue([
          { inviteeEmail: 'carol@cipherion.test' },
        ]);
        mocks.user.findMany.mockResolvedValue([]);
      });

      it('refuses a new person once every seat is held', async () => {
        billing.paidPlanFor.mockResolvedValue(company(3));

        const body = await refusal(
          assertPersonAllowed('group-1', user.id, invitee, tx),
        );

        expect(body).toMatchObject({
          code: 'PLAN_LIMIT_REACHED',
          limit: 'seats',
          max: 3,
        });
        expect(mocks.groupMember.count).not.toHaveBeenCalled();
        expect(mocks.$executeRaw.mock.calls[0]).toContain('plan:seats:user-1');
      });

      it('lets in someone who already holds a seat, by account or address', async () => {
        billing.paidPlanFor.mockResolvedValue(company(3));

        await expect(
          assertPersonAllowed('group-2', user.id, {
            email: 'x@cipherion.test',
            userId: 'member-1',
          }),
        ).resolves.toBeUndefined();
        await expect(
          assertPersonAllowed('group-2', user.id, {
            email: 'Carol@Cipherion.test',
          }),
        ).resolves.toBeUndefined();
      });

      it('lets a new person in while a seat is free', async () => {
        billing.paidPlanFor.mockResolvedValue(company(4));

        await expect(
          assertPersonAllowed('group-1', user.id, invitee),
        ).resolves.toBeUndefined();
      });

      it('counts an invitation to an existing account as that account', async () => {
        billing.paidPlanFor.mockResolvedValue(company(3));
        mocks.user.findMany.mockResolvedValue([
          { id: 'member-1', email: 'carol@cipherion.test' },
        ]);

        // The admin and member-1 (also invited as carol): 2 of 3 seats.
        await expect(
          assertPersonAllowed('group-1', user.id, invitee),
        ).resolves.toBeUndefined();
      });
    });
  });

  describe('assertDeviceAllowed', () => {
    it('counts active devices other than this one', async () => {
      mocks.device.count.mockResolvedValue(1);

      const body = await refusal(assertDeviceAllowed(user, 'dvc_new'));

      expect(body).toMatchObject({
        limit: 'devices',
        max: 1,
        message: 'The free plan allows 1 device',
      });
      expect(mocks.device.count).toHaveBeenCalledWith({
        where: { userId: user.id, status: 'ACTIVE', id: { not: 'dvc_new' } },
      });
    });
  });

  describe('usageRefusal', () => {
    const now = new Date('2026-11-12T10:00:00.000Z');

    it('counts this month and passes below the limit', async () => {
      mocks.envelopeDelivery.count.mockResolvedValue(499);

      await expect(
        usageRefusal(tx, user.id, 'ENCRYPT', now),
      ).resolves.toBeNull();
      expect(mocks.envelopeDelivery.count).toHaveBeenCalledWith({
        where: {
          userId: user.id,
          operation: 'ENCRYPT',
          createdAt: { gte: new Date('2026-11-01T00:00:00.000Z') },
        },
      });
      expect(mocks.$executeRaw.mock.calls[0]).toContain(
        `plan:usage:${user.id}`,
      );
    });

    it('returns a refusal with the reset time at the limit', async () => {
      billing.freePlan.mockResolvedValue(freePlan({ decryptionsPerMonth: 2 }));
      mocks.envelopeDelivery.count.mockResolvedValue(2);

      const refused = await usageRefusal(tx, user.id, 'DECRYPT', now);

      expect(refused).toBeInstanceOf(ForbiddenException);
      expect(refused?.getResponse()).toMatchObject({
        code: 'PLAN_LIMIT_REACHED',
        limit: 'decryptionsPerMonth',
        max: 2,
        message: 'The free plan allows 2 decryptions a month',
        resetsAt: '2026-12-01T00:00:00.000Z',
      });
    });

    it('neither locks nor counts on an unlimited tier', async () => {
      billing.paidPlanFor.mockResolvedValue(pro());
      await expect(
        usageRefusal(tx, user.id, 'ENCRYPT', now),
      ).resolves.toBeNull();
      expect(mocks.envelopeDelivery.count).not.toHaveBeenCalled();
      expect(mocks.$executeRaw).not.toHaveBeenCalled();
    });

    it("refuses at a paid tier's monthly limit", async () => {
      billing.paidPlanFor.mockResolvedValue(pro({ encryptionsPerMonth: 3 }));
      mocks.envelopeDelivery.count.mockResolvedValue(3);
      const refused = await usageRefusal(tx, user.id, 'ENCRYPT', now);
      expect(refused?.getResponse()).toMatchObject({
        max: 3,
        message: 'The Pro plan allows 3 encryptions a month',
      });
    });
  });

  describe('planLimitsFor', () => {
    const now = new Date('2026-12-31T23:00:00.000Z');

    beforeEach(() => {
      mocks.project.count.mockResolvedValue(1);
      mocks.device.count.mockResolvedValue(2);
      mocks.envelopeDelivery.groupBy.mockResolvedValue([
        { operation: 'ENCRYPT', _count: { _all: 7 } },
      ]);
    });

    it('gives the free-plan maximums and what is used', async () => {
      await expect(planLimitsFor(user, now)).resolves.toEqual({
        master: false,
        plan: {
          code: 'free',
          name: 'Free',
          status: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        },
        projects: { max: 1, used: 1 },
        groupsPerProject: 2,
        peoplePerGroup: 3,
        seats: null,
        devices: { max: 1, used: 2 },
        encryptions: {
          max: 500,
          used: 7,
          resetsAt: new Date('2027-01-01T00:00:00.000Z'),
        },
        decryptions: {
          max: 500,
          used: 0,
          resetsAt: new Date('2027-01-01T00:00:00.000Z'),
        },
      });
    });

    it("gives a subscriber the tier's maximums and its period", async () => {
      billing.paidPlanFor.mockResolvedValue(
        pro({ projects: 10, devices: null }),
      );
      await expect(planLimitsFor(user, now)).resolves.toMatchObject({
        master: false,
        plan: {
          code: 'pro',
          name: 'Pro',
          status: 'ACTIVE',
          currentPeriodEnd: PERIOD_END,
          cancelAtPeriodEnd: false,
        },
        projects: { max: 10, used: 1 },
        devices: { max: null, used: 2 },
        encryptions: { max: null, used: 7 },
      });
    });

    it('counts nothing again when the caller has the counts', async () => {
      const limits = await planLimitsFor(user, now, {
        loadUsed: () => Promise.resolve({ projects: 4, devices: 5 }),
      });
      expect(limits).toMatchObject({
        projects: { used: 4 },
        devices: { used: 5 },
      });
      expect(mocks.project.count).not.toHaveBeenCalled();
      expect(mocks.device.count).not.toHaveBeenCalled();
    });

    it('counts operations every time, unless a recent count will do', async () => {
      clearRecentOperations();
      await planLimitsFor(user, now);
      await planLimitsFor(user, now);
      expect(mocks.envelopeDelivery.groupBy).toHaveBeenCalledTimes(2);

      const recent = await planLimitsFor(user, now, { recent: true });
      await planLimitsFor(user, now, { recent: true });
      expect(mocks.envelopeDelivery.groupBy).toHaveBeenCalledTimes(3);
      expect(recent.encryptions.used).toBe(7);
    });

    it('gives the master no maximums', async () => {
      const limits = await planLimitsFor(master, now);
      expect(billing.paidPlanFor).not.toHaveBeenCalled();
      expect(limits).toMatchObject({
        master: true,
        plan: { code: 'master', status: null },
        projects: { max: null, used: 1 },
        groupsPerProject: null,
        peoplePerGroup: null,
        devices: { max: null },
        encryptions: { max: null, used: 7 },
      });
    });
  });
});
