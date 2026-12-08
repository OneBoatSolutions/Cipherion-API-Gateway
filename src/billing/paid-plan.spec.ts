import { clearPaidPlanCache, paidPlanFor } from './paid-plan.js';

const db = vi.hoisted(() => ({ subscription: { findFirst: vi.fn() } }));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));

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
