import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/cipseq/client.js';
import {
  applyInvoiceState,
  changeSeats,
  runInvoiceRenewals,
  settleInvoice,
  subscribeByInvoice,
} from './company-billing.js';

const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  subscription: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  billingInvoice: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  billingCustomer: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  seatChange: { create: vi.fn() },
  billingAlert: { createMany: vi.fn() },
}));
const provider = vi.hoisted(() => ({
  provider: 'RAZORPAY',
  createInvoice: vi.fn(),
  fetchInvoice: vi.fn(),
  cancelInvoice: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  auditEvent: vi.fn(),
  afterChange: vi.fn(),
  clearPaidPlanCache: vi.fn(),
  countSeatsUsed: vi.fn(),
  send: vi.fn(),
  findMasterAccounts: vi.fn(),
}));

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    accountProfile: { findUnique: vi.fn() },
  },
}));
vi.mock('../lib/mailer.js', () => ({ mailer: { send: mocks.send } }));
vi.mock('../cipseq/audit.js', () => ({ auditEvent: mocks.auditEvent }));
vi.mock('../master/admin-keys.js', () => ({
  findMasterAccounts: mocks.findMasterAccounts,
}));
vi.mock('./paid-plan.js', () => ({
  clearPaidPlanCache: mocks.clearPaidPlanCache,
  RENEWAL_GRACE_DAYS: 3,
}));
vi.mock('./razorpay.js', () => ({
  billingProvider: () => provider,
  razorpayConfig: () => ({}),
}));
vi.mock('./billing-common.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./billing-common.js')>()),
  afterChange: mocks.afterChange,
}));
vi.mock('./seats.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./seats.js')>()),
  countSeatsUsed: mocks.countSeatsUsed,
}));

// The mocked models stand in for a transaction client.
const tx = db as never;
const DAY = 86_400_000;
const START = new Date('2027-04-01T00:00:00.000Z');
const END = new Date('2027-05-01T00:00:00.000Z');
const NEXT_END = new Date('2027-06-01T00:00:00.000Z');
const DAY_26 = new Date('2027-04-26T09:00:00.000Z');
const PRICE = {
  id: 'price-1',
  period: 'MONTHLY' as const,
  currency: 'INR',
  amountMinor: 9_900n,
  plan: { code: 'business', name: 'Business' },
};
const issued = (amountMinor: bigint, id = 'inv_1') => ({
  providerInvoiceId: id,
  providerOrderId: `order_${id}`,
  providerSubscriptionId: null,
  providerPaymentId: null,
  amountMinor,
  taxMinor: null,
  currency: 'INR',
  status: 'issued',
  periodStart: null,
  periodEnd: null,
  invoiceUrl: 'https://rzp.io/i/x',
  paidAt: null,
});
const VIEW_ROW = {
  id: 'invoice-1',
  subscriptionId: 'subscription-1',
  kind: 'PERIOD',
  amountMinor: 29_700n,
  taxMinor: null,
  currency: 'INR',
  status: 'issued',
  seats: 3,
  periodStart: null,
  periodEnd: null,
  dueAt: null,
  invoiceUrl: null,
  providerOrderId: 'order_1',
  paidAt: null,
};
const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'test',
  });
const conflictCode = async (promise: Promise<unknown>) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ConflictException);
  return ((error as ConflictException).getResponse() as { code: string }).code;
};

describe('company billing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((work: (tx: typeof db) => unknown) =>
      work(db),
    );
    db.billingInvoice.findUniqueOrThrow.mockResolvedValue(VIEW_ROW);
    db.billingInvoice.create.mockResolvedValue({ id: 'invoice-1' });
    db.billingInvoice.findMany.mockResolvedValue([]);
    db.billingInvoice.updateMany.mockResolvedValue({ count: 1 });
    db.billingCustomer.findUnique.mockResolvedValue({
      providerCustomerId: 'cust_1',
    });
    db.billingCustomer.findUniqueOrThrow.mockResolvedValue({
      providerCustomerId: 'cust_1',
    });
    db.subscription.findMany.mockResolvedValue([]);
    provider.cancelInvoice.mockResolvedValue(undefined);
    mocks.countSeatsUsed.mockResolvedValue(2);
    mocks.findMasterAccounts.mockResolvedValue([]);
  });

  describe('subscribeByInvoice', () => {
    const input = {
      userId: 'user-1',
      providerCustomerId: 'cust_1',
      price: PRICE,
      seats: 3,
      paymentTermsDays: 0,
      actorUserId: 'user-1',
    };

    it('refuses fewer seats than are in use, before invoicing', async () => {
      mocks.countSeatsUsed.mockResolvedValue(4);
      await expect(conflictCode(subscribeByInvoice(input))).resolves.toBe(
        'SEATS_IN_USE',
      );
      expect(provider.createInvoice).not.toHaveBeenCalled();
    });

    it('paid in advance: issues the first invoice, payable for 7 days, and waits for it', async () => {
      provider.createInvoice.mockResolvedValue(issued(29_700n));

      await expect(subscribeByInvoice(input, START)).resolves.toMatchObject({
        invoice: { amountMinor: 29_700, providerOrderId: 'order_1' },
      });

      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          providerCustomerId: 'cust_1',
          line: expect.objectContaining({
            unitAmountMinor: 9_900n,
            quantity: 3,
          }),
          expireBy: new Date(START.getTime() + 7 * DAY),
        }),
      );
      expect(db.subscription.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          collection: 'INVOICE',
          status: 'CREATED',
          seats: 3,
          currentPeriodStart: null,
          currentPeriodEnd: null,
        }),
      });
      expect(mocks.auditEvent.mock.calls.map((call) => call[1])).toEqual([
        'subscription.created',
        'billing.invoice_issued',
      ]);
      expect(mocks.afterChange).not.toHaveBeenCalled();
    });

    it('with payment terms: starts now, due in N days and payable 30 more', async () => {
      provider.createInvoice.mockResolvedValue(issued(29_700n));

      await subscribeByInvoice({ ...input, paymentTermsDays: 15 }, START);

      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          expireBy: new Date(START.getTime() + 45 * DAY),
        }),
      );
      expect(db.subscription.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'ACTIVE',
          currentPeriodStart: START,
          currentPeriodEnd: END,
        }),
      });
      expect(db.billingInvoice.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            dueAt: new Date(START.getTime() + 15 * DAY),
          }),
        }),
      );
      expect(mocks.afterChange).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'CREATED', to: 'ACTIVE' }),
      );
    });

    it('cancels its invoice when another request won', async () => {
      provider.createInvoice.mockResolvedValue(issued(29_700n));
      db.subscription.create.mockRejectedValue(uniqueViolation());

      await expect(conflictCode(subscribeByInvoice(input))).resolves.toBe(
        'SUBSCRIPTION_EXISTS',
      );
      expect(provider.cancelInvoice).toHaveBeenCalledWith('inv_1');
    });
  });

  describe('applyInvoiceState', () => {
    const sub = (fields: Record<string, unknown> = {}) => ({
      id: 'subscription-1',
      userId: 'user-1',
      status: 'ACTIVE',
      seats: 3,
      currentPeriodEnd: END,
      price: {
        period: 'MONTHLY',
        plan: { code: 'business', name: 'Business' },
      },
      ...fields,
    });
    const invoiceRow = (fields: Record<string, unknown> = {}) => ({
      id: 'invoice-1',
      kind: 'PERIOD',
      status: 'issued',
      seats: 3,
      periodStart: null,
      periodEnd: null,
      ...fields,
    });
    const given = (
      row: ReturnType<typeof invoiceRow>,
      subscription: ReturnType<typeof sub>,
    ) => {
      db.billingInvoice.findUnique.mockResolvedValue({
        subscriptionId: subscription.id,
        kind: row.kind,
      });
      db.billingInvoice.findUniqueOrThrow.mockResolvedValue(row);
      db.subscription.findUniqueOrThrow.mockResolvedValue(subscription);
    };
    const paid = {
      ...issued(29_700n),
      status: 'paid',
      providerPaymentId: 'pay_1',
      paidAt: new Date('2027-04-03T10:00:00.000Z'),
    };

    it('ignores an invoice it did not issue, and a subscription charge', async () => {
      db.billingInvoice.findUnique.mockResolvedValue(null);
      await expect(applyInvoiceState(tx, paid, 'webhook')).resolves.toBeNull();

      db.billingInvoice.findUnique.mockResolvedValue({
        subscriptionId: 'subscription-1',
        kind: 'SUBSCRIPTION_CHARGE',
      });
      await expect(applyInvoiceState(tx, paid, 'webhook')).resolves.toBeNull();
      expect(db.billingInvoice.update).not.toHaveBeenCalled();
    });

    it('starts a company plan for one period from the payment', async () => {
      given(invoiceRow(), sub({ status: 'CREATED', currentPeriodEnd: null }));

      const outcome = await applyInvoiceState(tx, paid, 'webhook');

      const until = new Date('2027-05-03T10:00:00.000Z');
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: paid.paidAt,
          currentPeriodEnd: until,
          seats: 3,
          nextSeats: null,
        },
      });
      expect(outcome?.change).toMatchObject({
        from: 'CREATED',
        to: 'ACTIVE',
        currentPeriodEnd: until,
      });
      expect(mocks.auditEvent.mock.calls.map((call) => call[1])).toEqual([
        'billing.invoice_paid',
        'subscription.status_changed',
      ]);
    });

    it('does nothing for a payment it already applied', async () => {
      given(invoiceRow({ status: 'paid' }), sub());
      await expect(applyInvoiceState(tx, paid, 'webhook')).resolves.toBeNull();
      expect(mocks.auditEvent).not.toHaveBeenCalled();
    });

    it('only marks the next period paid ahead of time, so its seats wait for it', async () => {
      given(
        invoiceRow({ seats: 2, periodStart: END, periodEnd: NEXT_END }),
        sub(),
      );

      const outcome = await applyInvoiceState(tx, paid, 'webhook', DAY_26);

      expect(db.billingInvoice.update).toHaveBeenCalledTimes(1);
      expect(db.subscription.update).not.toHaveBeenCalled();
      expect(outcome?.change).toBeNull();
    });

    it('moves to the next period when paid during the grace days', async () => {
      given(
        invoiceRow({ seats: 2, periodStart: END, periodEnd: NEXT_END }),
        sub({ status: 'PENDING' }),
      );

      const outcome = await applyInvoiceState(
        tx,
        paid,
        'webhook',
        new Date(END.getTime() + DAY),
      );

      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: END,
          currentPeriodEnd: NEXT_END,
          seats: 2,
          nextSeats: null,
        },
      });
      expect(outcome?.change).toMatchObject({ from: 'PENDING', to: 'ACTIVE' });
    });

    it('adds paid seats, and has the renewal invoice issued again', async () => {
      given(invoiceRow({ kind: 'SEATS', seats: 5 }), sub());

      const outcome = await applyInvoiceState(tx, paid, 'checkout');

      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { seats: 5 },
      });
      expect(outcome).toMatchObject({
        change: null,
        refreshRenewalOf: 'subscription-1',
      });
    });

    it('ends a subscription whose first invoice expired', async () => {
      given(invoiceRow(), sub({ status: 'CREATED', currentPeriodEnd: null }));

      const outcome = await applyInvoiceState(
        tx,
        { ...issued(29_700n), status: 'expired' },
        'webhook',
        DAY_26,
      );

      expect(db.billingInvoice.update).toHaveBeenCalledWith({
        where: { id: 'invoice-1' },
        data: { status: 'expired' },
      });
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { status: 'EXPIRED', endedAt: DAY_26 },
      });
      expect(outcome?.change).toMatchObject({ to: 'EXPIRED' });
    });

    it('raises one alert for a payment after the plan ended, and starts nothing', async () => {
      given(invoiceRow(), sub({ status: 'EXPIRED' }));
      db.billingAlert.createMany.mockResolvedValue({ count: 1 });

      const outcome = await applyInvoiceState(tx, paid, 'webhook');

      expect(db.billingInvoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'paid' }),
        }),
      );
      expect(db.subscription.update).not.toHaveBeenCalled();
      expect(db.billingAlert.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            kind: 'UNSERVED_PAYMENT',
            detail: 'paid_after_end',
            subjectId: 'pay_1',
            providerPaymentId: 'pay_1',
            amountMinor: 29_700n,
          }),
        ],
        skipDuplicates: true,
      });
      expect(outcome?.alert).toMatchObject({ detail: 'paid_after_end' });

      // Found again (the webhook and the hourly check): no second alert.
      vi.clearAllMocks();
      given(invoiceRow(), sub({ status: 'EXPIRED' }));
      db.billingAlert.createMany.mockResolvedValue({ count: 0 });
      await expect(
        applyInvoiceState(tx, paid, 'reconcile'),
      ).resolves.toMatchObject({ alert: null });
    });

    it("stores a payment for an invoice it had cancelled as paid_late, so the period's other invoice stands", async () => {
      given(invoiceRow({ status: 'cancelled' }), sub());
      db.billingAlert.createMany.mockResolvedValue({ count: 1 });

      const outcome = await applyInvoiceState(tx, paid, 'webhook');

      expect(db.billingInvoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'paid_late' }),
        }),
      );
      expect(db.subscription.update).not.toHaveBeenCalled();
      expect(outcome?.alert).toMatchObject({ detail: 'paid_after_cancel' });

      // And never again.
      given(invoiceRow({ status: 'paid_late' }), sub());
      await expect(applyInvoiceState(tx, paid, 'webhook')).resolves.toBeNull();
    });
  });

  describe('settleInvoice', () => {
    const given = (row: Record<string, unknown>) => {
      db.billingInvoice.findUnique.mockResolvedValue({
        subscriptionId: 'subscription-1',
        kind: 'PERIOD',
      });
      db.billingInvoice.findUniqueOrThrow.mockResolvedValue({
        id: 'invoice-1',
        kind: 'PERIOD',
        seats: 3,
        periodStart: null,
        periodEnd: null,
        ...row,
      });
      db.subscription.findUniqueOrThrow.mockResolvedValue({
        id: 'subscription-1',
        userId: 'user-1',
        status: 'CREATED',
        seats: 3,
        currentPeriodEnd: null,
        price: {
          period: 'MONTHLY',
          plan: { code: 'business', name: 'Business' },
        },
      });
    };

    it('applies an invoice paid with its webhook lost, and cancels nothing', async () => {
      given({ status: 'issued' });
      provider.fetchInvoice.mockResolvedValue({
        ...issued(29_700n),
        status: 'paid',
        providerPaymentId: 'pay_1',
        paidAt: START,
      });

      await expect(
        settleInvoice('inv_1', { cancel: true, source: 'renewal' }),
      ).resolves.toBe('paid');
      expect(provider.cancelInvoice).not.toHaveBeenCalled();
      expect(db.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });

    it('cancels one still open, and leaves recording it to the caller', async () => {
      provider.fetchInvoice.mockResolvedValue(issued(29_700n));
      provider.cancelInvoice.mockResolvedValue({
        ...issued(29_700n),
        status: 'cancelled',
      });

      await expect(
        settleInvoice('inv_1', { cancel: true, source: 'user' }),
      ).resolves.toBe('cancelled');
      expect(db.billingInvoice.update).not.toHaveBeenCalled();
    });

    it('applies the payment when the cancel is refused because it was just paid', async () => {
      given({ status: 'issued' });
      provider.fetchInvoice
        .mockResolvedValueOnce(issued(29_700n))
        .mockResolvedValueOnce({
          ...issued(29_700n),
          status: 'paid',
          providerPaymentId: 'pay_1',
          paidAt: START,
        });
      provider.cancelInvoice.mockRejectedValue(new Error('refused'));

      await expect(
        settleInvoice('inv_1', { cancel: true, source: 'user' }),
      ).resolves.toBe('paid');
      expect(db.subscription.update).toHaveBeenCalled();
    });

    it("throws when Razorpay can't answer, so nothing is ended on a guess", async () => {
      provider.fetchInvoice.mockRejectedValue(new Error('down'));
      await expect(
        settleInvoice('inv_1', { cancel: true, source: 'renewal' }),
      ).rejects.toThrow('down');
      expect(provider.cancelInvoice).not.toHaveBeenCalled();
    });

    it('only reads, with cancel off (the hourly check)', async () => {
      provider.fetchInvoice.mockResolvedValue(issued(29_700n));
      await expect(
        settleInvoice('inv_1', { cancel: false, source: 'reconcile' }),
      ).resolves.toBe('issued');
      expect(provider.cancelInvoice).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('changeSeats', () => {
    const actor = { userId: 'user-1', source: 'user' as const };
    const live = (fields: Record<string, unknown> = {}) => ({
      id: 'subscription-1',
      status: 'ACTIVE',
      collection: 'INVOICE',
      seats: 3000,
      nextSeats: null,
      paymentTermsDays: 0,
      currentPeriodStart: START,
      currentPeriodEnd: END,
      price: PRICE,
      ...fields,
    });

    it('needs an active company plan', async () => {
      db.subscription.findFirst.mockResolvedValue(null);
      await expect(changeSeats('user-1', 5, actor)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      db.subscription.findFirst.mockResolvedValue(
        live({ collection: 'AUTOPAY' }),
      );
      await expect(conflictCode(changeSeats('user-1', 5, actor))).resolves.toBe(
        'SEAT_CHANGE_UNSUPPORTED',
      );

      db.subscription.findFirst.mockResolvedValue(live({ status: 'CREATED' }));
      await expect(conflictCode(changeSeats('user-1', 5, actor))).resolves.toBe(
        'SEAT_CHANGE_UNSUPPORTED',
      );
    });

    it('lowers seats from the next period, never below those in use', async () => {
      db.subscription.findFirst.mockResolvedValue(live());
      mocks.countSeatsUsed.mockResolvedValue(2950);

      await expect(
        conflictCode(changeSeats('user-1', 2900, actor, DAY_26)),
      ).resolves.toBe('SEATS_IN_USE');

      await expect(
        changeSeats('user-1', 2950, actor, DAY_26),
      ).resolves.toBeNull();
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { nextSeats: 2950 },
      });
      expect(db.seatChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromSeats: 3000,
          toSeats: 2950,
          effective: 'NEXT_PERIOD',
        }),
      });
      expect(provider.createInvoice).not.toHaveBeenCalled();
    });

    it('invoices added seats for the days left (the day-26 example)', async () => {
      db.subscription.findFirst.mockResolvedValue(live({ nextSeats: 2900 }));
      db.billingInvoice.findMany.mockResolvedValueOnce([
        { id: 'invoice-0', providerInvoiceId: 'inv_0' },
      ]);
      provider.createInvoice.mockResolvedValue(issued(165_000n, 'inv_2'));

      await changeSeats('user-1', 3100, actor, DAY_26);

      // 100 seats × ₹99 × 5 of 30 days (the 26th counts) = ₹1,650.
      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          line: expect.objectContaining({
            unitAmountMinor: 165_000n,
            quantity: 1,
          }),
          expireBy: END,
        }),
      );
      // The unpaid seats invoice it replaces is cancelled first.
      expect(provider.cancelInvoice).toHaveBeenCalledWith('inv_0');
      expect(provider.cancelInvoice.mock.invocationCallOrder[0]).toBeLessThan(
        provider.createInvoice.mock.invocationCallOrder[0],
      );
      // Paid in advance: the seats come with the payment.
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { nextSeats: null },
      });
      expect(db.seatChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          fromSeats: 3000,
          toSeats: 3100,
          effective: 'NOW',
          invoiceId: 'invoice-1',
        }),
      });
    });

    it('with payment terms, adds the seats at once', async () => {
      db.subscription.findFirst.mockResolvedValue(
        live({ paymentTermsDays: 30 }),
      );
      provider.createInvoice.mockResolvedValue(issued(165_000n, 'inv_2'));
      db.subscription.findUnique.mockResolvedValue(null);

      await changeSeats('user-1', 3100, actor, DAY_26);

      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { seats: 3100, nextSeats: null },
      });
      expect(mocks.clearPaidPlanCache).toHaveBeenCalledWith('user-1');
    });

    it('charges at least ₹1', async () => {
      db.subscription.findFirst.mockResolvedValue(live({ seats: 3 }));
      provider.createInvoice.mockResolvedValue(issued(100n, 'inv_2'));

      await changeSeats(
        'user-1',
        4,
        actor,
        new Date('2027-04-30T23:00:00.000Z'),
      );

      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          line: expect.objectContaining({ unitAmountMinor: 330n }),
        }),
      );

      provider.createInvoice.mockClear();
      db.subscription.findFirst.mockResolvedValue(
        live({ seats: 3, price: { ...PRICE, amountMinor: 1_000n } }),
      );
      await changeSeats(
        'user-1',
        4,
        actor,
        new Date('2027-04-30T23:00:00.000Z'),
      );
      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          line: expect.objectContaining({ unitAmountMinor: 100n }),
        }),
      );
    });
  });

  describe('runInvoiceRenewals', () => {
    const live = (fields: Record<string, unknown> = {}) => ({
      id: 'subscription-1',
      userId: 'user-1',
      status: 'ACTIVE',
      seats: 3000,
      nextSeats: null,
      paymentTermsDays: 0,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: END,
      price: PRICE,
      ...fields,
    });
    const nextInvoice = (status: string) => ({
      id: 'invoice-2',
      status,
      providerInvoiceId: 'inv_2',
      seats: 2900,
      periodEnd: NEXT_END,
    });

    it("issues the next period's invoice 7 days ahead, for nextSeats, once", async () => {
      db.subscription.findMany
        .mockResolvedValueOnce([live({ nextSeats: 2900 })])
        .mockResolvedValue([]);
      db.billingInvoice.findFirst.mockResolvedValue(null);
      provider.createInvoice.mockResolvedValue(issued(28_710_000n, 'inv_2'));

      const run = await runInvoiceRenewals(new Date(END.getTime() - 7 * DAY));

      expect(run.issued).toBe(1);
      expect(provider.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          line: expect.objectContaining({ quantity: 2900 }),
          // Paid in advance, payable through the grace days.
          expireBy: new Date(END.getTime() + 3 * DAY),
        }),
      );
      expect(db.billingInvoice.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: 'PERIOD',
            seats: 2900,
            periodStart: END,
            periodEnd: NEXT_END,
            dueAt: END,
          }),
        }),
      );
    });

    it('issues nothing before the notice days, or twice', async () => {
      db.subscription.findMany
        .mockResolvedValueOnce([live()])
        .mockResolvedValue([]);
      await runInvoiceRenewals(new Date(END.getTime() - 8 * DAY));
      expect(db.billingInvoice.findFirst).not.toHaveBeenCalled();

      db.subscription.findMany
        .mockResolvedValueOnce([live()])
        .mockResolvedValue([]);
      db.billingInvoice.findFirst.mockResolvedValue({ id: 'invoice-2' });
      await expect(
        runInvoiceRenewals(new Date(END.getTime() - 2 * DAY)),
      ).resolves.toMatchObject({ issued: 0 });
      expect(provider.createInvoice).not.toHaveBeenCalled();
    });

    it('moves to the next period paid ahead, with its seats', async () => {
      db.subscription.findMany
        .mockResolvedValueOnce([live()])
        .mockResolvedValue([]);
      // Already issued, so not issued again; and paid.
      db.billingInvoice.findFirst.mockResolvedValue(nextInvoice('paid'));
      db.subscription.findUniqueOrThrow.mockResolvedValue({
        status: 'ACTIVE',
        currentPeriodEnd: END,
      });

      const run = await runInvoiceRenewals(new Date(END.getTime() + 60_000));

      expect(run.rolled).toBe(1);
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: {
          currentPeriodStart: END,
          currentPeriodEnd: NEXT_END,
          seats: 2900,
          nextSeats: null,
        },
      });
    });

    it('unpaid in advance: 3 days of grace, then the end', async () => {
      const unpaid = () => {
        db.subscription.findMany
          .mockResolvedValueOnce([live()])
          .mockResolvedValue([]);
        // The renewal is issued, and not paid.
        db.billingInvoice.findFirst.mockResolvedValue(nextInvoice('issued'));
        db.subscription.findUniqueOrThrow.mockResolvedValue({
          status: 'ACTIVE',
          currentPeriodEnd: END,
        });
      };

      unpaid();
      await expect(
        runInvoiceRenewals(new Date(END.getTime() + DAY)),
      ).resolves.toMatchObject({ lapsed: 1 });
      expect(db.subscription.update).toHaveBeenLastCalledWith({
        where: { id: 'subscription-1' },
        data: { status: 'PENDING' },
      });
      expect(provider.cancelInvoice).not.toHaveBeenCalled();

      unpaid();
      // Asked first: still unpaid at Razorpay.
      provider.fetchInvoice.mockResolvedValue({
        providerInvoiceId: 'inv_2',
        status: 'issued',
      });
      const after = new Date(END.getTime() + 3 * DAY + 60_000);
      await expect(runInvoiceRenewals(after)).resolves.toMatchObject({
        expired: 1,
      });
      expect(provider.fetchInvoice).toHaveBeenCalledWith('inv_2');
      expect(db.subscription.update).toHaveBeenLastCalledWith({
        where: { id: 'subscription-1' },
        data: { status: 'EXPIRED', endedAt: END },
      });
      expect(provider.cancelInvoice).toHaveBeenCalledWith('inv_2');
      expect(mocks.afterChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: 'ACTIVE', to: 'EXPIRED' }),
      );
    });

    it('with payment terms, starts the next period on its issued invoice', async () => {
      db.subscription.findMany
        .mockResolvedValueOnce([live({ paymentTermsDays: 30 })])
        .mockResolvedValue([]);
      db.billingInvoice.findFirst.mockResolvedValue(nextInvoice('issued'));
      db.subscription.findUniqueOrThrow.mockResolvedValue({
        status: 'ACTIVE',
        currentPeriodEnd: END,
      });

      await expect(
        runInvoiceRenewals(new Date(END.getTime() + 60_000)),
      ).resolves.toMatchObject({ rolled: 1 });
    });

    it('ends a cancelled plan at the end of its period', async () => {
      db.subscription.findMany
        .mockResolvedValueOnce([live({ cancelAtPeriodEnd: true })])
        .mockResolvedValue([]);
      db.subscription.findUniqueOrThrow.mockResolvedValue({
        status: 'ACTIVE',
        currentPeriodEnd: END,
      });

      await runInvoiceRenewals(new Date(END.getTime() + 60_000));

      expect(db.billingInvoice.findFirst).not.toHaveBeenCalled();
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: 'subscription-1' },
        data: { status: 'CANCELLED', endedAt: END },
      });
    });

    it('tells the master accounts once about an overdue invoice with terms', async () => {
      db.billingInvoice.findMany.mockResolvedValue([
        {
          id: 'invoice-3',
          userId: 'user-1',
          amountMinor: 29_700n,
          dueAt: START,
        },
      ]);
      mocks.findMasterAccounts.mockResolvedValue([
        { id: 'master-1', name: 'Boss', email: 'boss@cipherion.test' },
      ]);

      await expect(runInvoiceRenewals(DAY_26)).resolves.toMatchObject({
        reminded: 1,
      });
      expect(db.billingInvoice.updateMany).toHaveBeenCalledWith({
        where: { id: 'invoice-3', remindedAt: null },
        data: { remindedAt: DAY_26 },
      });
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0][1]).toBe('master-1');
    });
  });
});
