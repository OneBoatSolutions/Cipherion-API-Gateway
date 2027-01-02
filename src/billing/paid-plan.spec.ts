import {
  clearPaidPlanCache,
  ensureFreePlan,
  FREE_PLAN_OVERRIDE,
  freePlan,
  paidPlanFor,
} from './paid-plan.js';
import { FREE_PLAN_DEFAULTS } from '../config/free-plan.js';

const db = vi.hoisted(() => ({
  subscription: { findFirst: vi.fn() },
  billingPlan: { findUnique: vi.fn(), upsert: vi.fn() },
}));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));

const FREE_ROW = {
  name: 'Free',
  maxProjects: 2,
  maxGroupsPerProject: 3,
  maxPeoplePerGroup: 4,
  maxDevices: null,
  maxEncryptionsPerMonth: 1000,
  maxDecryptionsPerMonth: 1000,
};

describe('the free plan', () => {
  const now = new Date('2027-01-10T12:00:00.000Z');

  beforeEach(() => {
    vi.resetAllMocks();
    clearPaidPlanCache();
    // The defaults, whatever the local environment sets.
    for (const name of Object.keys(FREE_PLAN_DEFAULTS)) {
      vi.stubEnv(name, '');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    FREE_PLAN_OVERRIDE.limits = null;
  });

  it("reads the free plan row's name and limits", async () => {
    db.billingPlan.findUnique.mockResolvedValue(FREE_ROW);
    await expect(freePlan(now)).resolves.toEqual({
      name: 'Free',
      limits: {
        projects: 2,
        groupsPerProject: 3,
        peoplePerGroup: 4,
        devices: null,
        encryptionsPerMonth: 1000,
        decryptionsPerMonth: 1000,
      },
    });
    expect(db.billingPlan.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { code: 'free' } }),
    );
  });

  it('keeps it for 30 seconds, until a tier changes', async () => {
    db.billingPlan.findUnique.mockResolvedValue(FREE_ROW);
    await freePlan(now);
    await freePlan(new Date(now.getTime() + 29_000));
    expect(db.billingPlan.findUnique).toHaveBeenCalledTimes(1);

    clearPaidPlanCache('user-1');
    await freePlan(new Date(now.getTime() + 29_500));
    expect(db.billingPlan.findUnique).toHaveBeenCalledTimes(1);

    clearPaidPlanCache();
    await freePlan(new Date(now.getTime() + 29_600));
    expect(db.billingPlan.findUnique).toHaveBeenCalledTimes(2);
  });

  it('falls back to the seed limits while there is no row', async () => {
    db.billingPlan.findUnique.mockResolvedValue(null);
    vi.stubEnv('FREE_PLAN_MAX_DEVICES', '3');
    await expect(freePlan(now)).resolves.toEqual({
      name: 'Free',
      limits: {
        projects: 1,
        groupsPerProject: 2,
        peoplePerGroup: 3,
        devices: 3,
        encryptionsPerMonth: 500,
        decryptionsPerMonth: 500,
      },
    });
  });

  it('uses the e2e override without reading the database', async () => {
    const limits = {
      projects: 9,
      groupsPerProject: 9,
      peoplePerGroup: 9,
      devices: 9,
      encryptionsPerMonth: 9,
      decryptionsPerMonth: 9,
    };
    FREE_PLAN_OVERRIDE.limits = limits;
    await expect(freePlan(now)).resolves.toEqual({ name: 'Free', limits });
    expect(db.billingPlan.findUnique).not.toHaveBeenCalled();
  });

  it('creates the row once, from the environment, and never overwrites it', async () => {
    vi.stubEnv('FREE_PLAN_MAX_PROJECTS', '5');
    await ensureFreePlan();
    expect(db.billingPlan.upsert).toHaveBeenCalledWith({
      where: { code: 'free' },
      create: {
        code: 'free',
        name: 'Free',
        sortOrder: 0,
        maxProjects: 5,
        maxGroupsPerProject: 2,
        maxPeoplePerGroup: 3,
        maxDevices: 1,
        maxEncryptionsPerMonth: 500,
        maxDecryptionsPerMonth: 500,
      },
      update: {},
    });
  });
});

const now = new Date('2027-01-10T12:00:00.000Z');
const PERIOD_END = new Date('2027-02-01T00:00:00.000Z');
const ROW = {
  status: 'ACTIVE',
  currentPeriodEnd: PERIOD_END,
  cancelAtPeriodEnd: false,
  collection: 'AUTOPAY',
  seats: 1,
  price: {
    plan: {
      code: 'pro',
      name: 'Pro',
      accountType: 'INDIVIDUAL',
      maxProjects: 10,
      maxGroupsPerProject: 20,
      maxPeoplePerGroup: 50,
      maxDevices: null,
      maxEncryptionsPerMonth: 10_000,
      maxDecryptionsPerMonth: null,
    },
  },
};

describe('paidPlanFor', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearPaidPlanCache();
  });

  it("returns the live subscription's tier and limits", async () => {
    db.subscription.findFirst.mockResolvedValue(ROW);
    await expect(paidPlanFor('user-1', now)).resolves.toEqual({
      code: 'pro',
      name: 'Pro',
      limits: {
        projects: 10,
        groupsPerProject: 20,
        peoplePerGroup: 50,
        devices: null,
        encryptionsPerMonth: 10_000,
        decryptionsPerMonth: null,
      },
      status: 'ACTIVE',
      currentPeriodEnd: PERIOD_END,
      cancelAtPeriodEnd: false,
      collection: 'AUTOPAY',
      seats: null,
    });
  });

  it("gives a company tier's paid seats", async () => {
    db.subscription.findFirst.mockResolvedValue({
      ...ROW,
      collection: 'INVOICE',
      seats: 40,
      price: { plan: { ...ROW.price.plan, accountType: 'COMPANY' } },
    });
    await expect(paidPlanFor('user-1', now)).resolves.toMatchObject({
      collection: 'INVOICE',
      seats: 40,
    });
  });

  it('gives a renewal 3 days of grace, and a cancelled one none', async () => {
    db.subscription.findFirst.mockResolvedValue(null);
    await expect(paidPlanFor('user-1', now)).resolves.toBeNull();
    const { where } = db.subscription.findFirst.mock.calls[0][0];
    expect(where).toEqual({
      userId: 'user-1',
      OR: [
        {
          status: { in: ['ACTIVE', 'PENDING'] },
          cancelAtPeriodEnd: false,
          currentPeriodEnd: { gt: new Date('2027-01-07T12:00:00.000Z') },
        },
        {
          status: { in: ['ACTIVE', 'PENDING', 'CANCELLED', 'COMPLETED'] },
          currentPeriodEnd: { gt: now },
        },
      ],
    });
  });

  it('keeps the answer for 30 seconds, until cleared', async () => {
    db.subscription.findFirst.mockResolvedValue(ROW);
    await paidPlanFor('user-1', now);
    await paidPlanFor('user-1', new Date(now.getTime() + 29_000));
    expect(db.subscription.findFirst).toHaveBeenCalledTimes(1);

    await paidPlanFor('user-1', new Date(now.getTime() + 31_000));
    expect(db.subscription.findFirst).toHaveBeenCalledTimes(2);

    clearPaidPlanCache('user-1');
    await paidPlanFor('user-1', new Date(now.getTime() + 32_000));
    expect(db.subscription.findFirst).toHaveBeenCalledTimes(3);
  });
});
