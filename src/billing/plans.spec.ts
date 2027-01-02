const { db, provider } = vi.hoisted(() => ({
  db: {
    billingPlan: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    billingPrice: { findMany: vi.fn(), create: vi.fn() },
    subscription: { groupBy: vi.fn() },
    auditEvent: { create: vi.fn() },
    $transaction: vi.fn(),
  },
  provider: { createPlan: vi.fn() },
}));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('../lib/prisma.js', () => ({
  prisma: { user: { findUnique: vi.fn() } },
}));
vi.mock('../lib/mailer.js', () => ({ mailer: { send: vi.fn() } }));
vi.mock('./razorpay.js', () => ({ billingProvider: () => provider }));
vi.mock('../master/admin-keys.js', () => ({
  adminKeyOwner: vi.fn().mockResolvedValue({
    name: 'Dashboard',
    createdByUserId: 'master-1',
  }),
  findMasterAccounts: vi.fn().mockResolvedValue([]),
}));

import { ConflictException } from '@nestjs/common';
import {
  createPrice,
  FREE_PLAN_FIXED,
  listPublicPlans,
  updatePlan,
} from './plans.js';

const LIMITS = {
  maxProjects: 1,
  maxGroupsPerProject: 2,
  maxPeoplePerGroup: 3,
  maxDevices: 1,
  maxEncryptionsPerMonth: 500,
  maxDecryptionsPerMonth: 500,
};
const FREE = {
  id: 'plan-free',
  code: 'free',
  name: 'Free',
  description: null,
  accountType: 'INDIVIDUAL',
  ...LIMITS,
  prices: [],
};
const PRO = {
  ...FREE,
  id: 'plan-pro',
  code: 'pro',
  name: 'Pro',
  prices: [
    {
      id: 'price-1',
      period: 'MONTHLY',
      currency: 'INR',
      amountMinor: 99900n,
      collection: 'AUTOPAY',
    },
  ],
};

const conflictCode = async (promise: Promise<unknown>) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ConflictException);
  return (error as ConflictException).getResponse();
};

describe('the free plan as a tier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.$transaction.mockImplementation((run: (tx: typeof db) => unknown) =>
      run(db),
    );
  });

  it('is listed first on the pricing page, with no prices', async () => {
    db.billingPlan.findMany.mockResolvedValue([PRO, FREE]);
    const plans = await listPublicPlans();
    expect(plans.map(({ code }) => code)).toEqual(['free', 'pro']);
    expect(plans[0]).toMatchObject({
      prices: [],
      limits: { projects: 1, devices: 1, encryptionsPerMonth: 500 },
    });
    expect(plans[1].prices).toEqual([
      expect.objectContaining({ id: 'price-1', amountMinor: 99900 }),
    ]);
    expect(db.billingPlan.findMany.mock.calls[0][0].where).toEqual({
      OR: [
        { code: 'free' },
        { active: true, prices: { some: { active: true, forUserId: null } } },
      ],
    });
  });

  it("can't be deactivated", async () => {
    db.billingPlan.findUnique.mockResolvedValue({ code: 'free' });
    await expect(
      conflictCode(updatePlan('key-1', 'plan-free', { active: false })),
    ).resolves.toMatchObject({ code: FREE_PLAN_FIXED });
    expect(db.billingPlan.update).not.toHaveBeenCalled();
  });

  it("can't have a price", async () => {
    db.billingPlan.findUnique.mockResolvedValue({
      id: 'plan-free',
      code: 'free',
      name: 'Free',
      description: null,
      accountType: 'INDIVIDUAL',
    });
    await expect(
      conflictCode(createPrice('key-1', 'plan-free', 'MONTHLY', 10000)),
    ).resolves.toMatchObject({ code: FREE_PLAN_FIXED });
    expect(provider.createPlan).not.toHaveBeenCalled();
  });

  it('has its limits changed like any tier', async () => {
    db.billingPlan.update.mockResolvedValue({
      id: 'plan-free',
      code: 'free',
      name: 'Free',
    });
    db.billingPlan.findUnique.mockResolvedValue(FREE);
    db.subscription.groupBy.mockResolvedValue([]);
    db.billingPrice.findMany.mockResolvedValue([]);

    await updatePlan('key-1', 'plan-free', { maxDevices: 2 });

    expect(db.billingPlan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'plan-free' },
        data: { maxDevices: 2 },
      }),
    );
    expect(db.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'billing.plan_updated' }),
    });
  });
});
