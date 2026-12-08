import { reconcileUser, runReconciliation } from './reconcile.js';

const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  billingInvoice: { findMany: vi.fn() },
  subscription: { findMany: vi.fn() },
}));
const provider = vi.hoisted(() => ({
  fetchSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  listSubscriptionInvoices: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  settleInvoice: vi.fn(),
  applySubscriptionState: vi.fn(),
  upsertInvoice: vi.fn(),
}));

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('./razorpay.js', () => ({
  billingProvider: () => provider,
  razorpayConfig: () => ({}),
}));
vi.mock('./company-billing.js', () => ({
  settleInvoice: mocks.settleInvoice,
}));
vi.mock('./subscriptions.js', () => ({
  applySubscriptionState: mocks.applySubscriptionState,
  upsertInvoice: mocks.upsertInvoice,
}));

const NOW = new Date('2027-04-10T03:00:00.000Z');
const DAY = 86_400_000;
const state = (status: string) => ({
  providerSubscriptionId: 'sub_1',
  status,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  endedAt: null,
  paidCount: 0,
});
const created = (ageDays: number) => ({
  id: 'subscription-1',
  providerSubscriptionId: 'sub_1',
  status: 'CREATED',
  createdAt: new Date(NOW.getTime() - ageDays * DAY),
});
const NO_PAUSE = { pauseMs: 0 };

describe('reconciliation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((work: (tx: typeof db) => unknown) =>
      work(db),
    );
    db.billingInvoice.findMany.mockResolvedValue([]);
    db.subscription.findMany.mockResolvedValue([]);
    mocks.applySubscriptionState.mockResolvedValue(false);
  });

  it('reads open invoices and unfinished checkouts, and cancels nothing that may be paid', async () => {
    db.billingInvoice.findMany.mockResolvedValueOnce([
      { id: 'invoice-1', providerInvoiceId: 'inv_1' },
      { id: 'invoice-2', providerInvoiceId: 'inv_2' },
    ]);
    mocks.settleInvoice
      .mockResolvedValueOnce('paid')
      .mockResolvedValueOnce('issued');
    db.subscription.findMany.mockResolvedValue([created(1)]);
    provider.fetchSubscription.mockResolvedValue(state('ACTIVE'));
    mocks.applySubscriptionState.mockResolvedValue(true);

    await expect(runReconciliation(NOW, NO_PAUSE)).resolves.toEqual({
      checked: 3,
      changed: 2,
      failed: 0,
    });
    expect(mocks.settleInvoice).toHaveBeenCalledWith('inv_1', {
      cancel: false,
      source: 'reconcile',
    });
    expect(mocks.applySubscriptionState).toHaveBeenCalledWith(
      state('ACTIVE'),
      NOW,
      'reconcile',
    );
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
    // Hourly: only invoices and checkouts older than 15 minutes, no charges.
    expect(db.billingInvoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'issued',
          createdAt: { lt: new Date(NOW.getTime() - 15 * 60_000) },
        }),
      }),
    );
    expect(provider.listSubscriptionInvoices).not.toHaveBeenCalled();
  });

  it('cancels a checkout left unpaid for more than 8 days', async () => {
    db.subscription.findMany.mockResolvedValue([created(9)]);
    provider.fetchSubscription.mockResolvedValue(state('CREATED'));
    provider.cancelSubscription.mockResolvedValue(state('CANCELLED'));

    await runReconciliation(NOW, NO_PAUSE);

    expect(provider.cancelSubscription).toHaveBeenCalledWith('sub_1', false);
    expect(mocks.applySubscriptionState).toHaveBeenCalledWith(
      state('CANCELLED'),
      NOW,
      'reconcile',
    );
  });

  it('leaves a younger unpaid checkout alone', async () => {
    db.subscription.findMany.mockResolvedValue([created(2)]);
    provider.fetchSubscription.mockResolvedValue(state('CREATED'));
    await runReconciliation(NOW, NO_PAUSE);
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
  });

  it('counts a failure and goes on', async () => {
    db.billingInvoice.findMany.mockResolvedValueOnce([
      { id: 'invoice-1', providerInvoiceId: 'inv_1' },
      { id: 'invoice-2', providerInvoiceId: 'inv_2' },
    ]);
    mocks.settleInvoice
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce('expired');

    await expect(runReconciliation(NOW, NO_PAUSE)).resolves.toEqual({
      checked: 2,
      changed: 1,
      failed: 1,
    });
  });

  it('daily: stores paid charges whose webhook never came', async () => {
    db.subscription.findMany.mockResolvedValue([
      { ...created(40), status: 'ACTIVE' },
    ]);
    provider.fetchSubscription.mockResolvedValue(state('ACTIVE'));
    provider.listSubscriptionInvoices.mockResolvedValue([
      { providerInvoiceId: 'inv_a', status: 'paid' },
      { providerInvoiceId: 'inv_b', status: 'paid' },
      { providerInvoiceId: 'inv_c', status: 'issued' },
    ]);
    db.billingInvoice.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ providerInvoiceId: 'inv_a', status: 'paid' }]);

    await expect(
      runReconciliation(NOW, { daily: true, pauseMs: 0 }),
    ).resolves.toMatchObject({ checked: 1, changed: 1 });

    expect(mocks.upsertInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.upsertInvoice).toHaveBeenCalledWith(db, {
      providerInvoiceId: 'inv_b',
      status: 'paid',
    });
    expect(db.subscription.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          collection: 'AUTOPAY',
          status: { notIn: ['CANCELLED', 'COMPLETED', 'EXPIRED'] },
        },
      }),
    );
  });

  it('re-syncs one customer, charges included', async () => {
    db.billingInvoice.findMany.mockResolvedValueOnce([
      { id: 'invoice-1', providerInvoiceId: 'inv_1' },
    ]);
    mocks.settleInvoice.mockResolvedValue('issued');
    db.subscription.findMany.mockResolvedValue([
      { ...created(100), status: 'CANCELLED' },
    ]);
    provider.fetchSubscription.mockResolvedValue(state('CANCELLED'));
    provider.listSubscriptionInvoices.mockResolvedValue([]);

    await expect(reconcileUser('user-1', NOW)).resolves.toEqual({
      checked: 2,
      changed: 0,
      failed: 0,
    });
    expect(db.billingInvoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1' }),
      }),
    );
    expect(provider.listSubscriptionInvoices).toHaveBeenCalledWith('sub_1');
    // An ended subscription is never cancelled again.
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
  });
});
