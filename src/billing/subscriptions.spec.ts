import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/cipseq/client.js';
import {
  cancelSubscription,
  handleWebhook,
  saveBillingDetails,
  subscribe,
  verifyCheckout,
} from './subscriptions.js';

const db = vi.hoisted(() => {
  const client = {
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    subscription: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    billingCustomer: { findUnique: vi.fn(), upsert: vi.fn() },
    billingPrice: { findFirst: vi.fn() },
    billingInvoice: { upsert: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    paymentEvent: { create: vi.fn() },
  };
  return client;
});
const provider = vi.hoisted(() => ({
  provider: 'RAZORPAY',
  publicKey: 'rzp_test_abc',
  createCustomer: vi.fn(),
  updateCustomer: vi.fn(),
  createSubscription: vi.fn(),
  fetchSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  verifyCheckout: vi.fn(),
  parseWebhook: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  auditEvent: vi.fn(),
  send: vi.fn(),
  userFind: vi.fn(),
  loadAccountType: vi.fn(),
  loadPhoneNumber: vi.fn(),
  isMaster: vi.fn(),
  effectivePlan: vi.fn(),
  clearPaidPlanCache: vi.fn(),
}));

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('../lib/prisma.js', () => ({
  prisma: { user: { findUnique: mocks.userFind } },
}));
vi.mock('../lib/mailer.js', () => ({ mailer: { send: mocks.send } }));
vi.mock('../cipseq/audit.js', () => ({ auditEvent: mocks.auditEvent }));
vi.mock('../dashboard/account-type.js', () => ({
  loadAccountType: mocks.loadAccountType,
}));
vi.mock('../dashboard/contact.js', () => ({
  loadPhoneNumber: mocks.loadPhoneNumber,
}));
vi.mock('../cipseq/plan-limits.js', () => ({
  isMaster: mocks.isMaster,
  effectivePlan: mocks.effectivePlan,
}));
vi.mock('./paid-plan.js', () => ({
  clearPaidPlanCache: mocks.clearPaidPlanCache,
}));
vi.mock('./razorpay.js', () => ({
  billingProvider: () => provider,
  razorpayConfig: () => ({}),
}));

const user = {
  id: 'user-1',
  name: 'Ada',
  email: 'ada@cipherion.test',
  emailVerified: true,
};
const PHONE = '+919876543210';
const PERIOD_START = new Date('2027-01-01T00:00:00.000Z');
const PERIOD_END = new Date('2027-02-01T00:00:00.000Z');
const PRICE = {
  id: 'price-1',
  period: 'MONTHLY',
  currency: 'INR',
  amountMinor: 99_900n,
  providerPlanId: 'plan_1',
  plan: { code: 'pro', name: 'Pro' },
};
const STORED = {
  id: 'subscription-1',
  userId: user.id,
  status: 'CREATED',
  providerStateAt: new Date('2027-01-01T00:00:00.000Z'),
  price: { plan: { code: 'pro', name: 'Pro' } },
};
const active = {
  providerSubscriptionId: 'sub_1',
  status: 'ACTIVE',
  currentPeriodStart: PERIOD_START,
  currentPeriodEnd: PERIOD_END,
  endedAt: null,
};

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'test',
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('subscriptions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((work: (tx: typeof db) => unknown) =>
      work(db),
    );
    mocks.isMaster.mockReturnValue(false);
    mocks.loadAccountType.mockResolvedValue({ accountType: 'COMPANY' });
    mocks.loadPhoneNumber.mockResolvedValue(PHONE);
    mocks.userFind.mockResolvedValue({ name: user.name, email: user.email });
    mocks.effectivePlan.mockResolvedValue({
      code: 'free',
      name: 'Free',
      paid: null,
    });
    db.billingCustomer.findUnique.mockResolvedValue({
      providerCustomerId: 'cust_1',
    });
    db.billingPrice.findFirst.mockResolvedValue(PRICE);
    db.subscription.findFirst.mockResolvedValue(null);
  });

  describe('handleWebhook', () => {
    const event = {
      eventId: 'evt_1',
      type: 'subscription.activated',
      createdAt: new Date('2027-01-01T00:05:00.000Z'),
      subscription: active,
    };

    it('stores the event, applies the state, audits and emails after the commit', async () => {
      provider.parseWebhook.mockReturnValue(event);
      db.subscription.findUnique.mockResolvedValue(STORED);

      await expect(handleWebhook(Buffer.from('{}'), {})).resolves.toEqual({
        received: true,
      });
      await settle();

      expect(db.paymentEvent.create).toHaveBeenCalledWith({
        data: {
          provider: 'RAZORPAY',
          eventId: 'evt_1',
          type: 'subscription.activated',
          subscriptionId: 'sub_1',
        },
      });
      expect(db.$executeRaw.mock.calls[0]).toContain(
        'billing:subscription:sub_1',
      );
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: STORED.id },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: PERIOD_START,
          currentPeriodEnd: PERIOD_END,
          endedAt: null,
          providerStateAt: event.createdAt,
        },
      });
      expect(mocks.auditEvent).toHaveBeenCalledWith(
        user.id,
        'subscription.status_changed',
        null,
        {
          subscriptionId: STORED.id,
          planCode: 'pro',
          from: 'CREATED',
          to: 'ACTIVE',
          source: 'webhook',
        },
        db,
      );
      expect(mocks.clearPaidPlanCache).toHaveBeenCalledWith(user.id);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0][0]).toMatchObject({
        to: user.email,
        subject: 'Your Cipherion subscription is active',
      });
    });

    it('changes nothing for an event it has already run', async () => {
      provider.parseWebhook.mockReturnValue(event);
      db.paymentEvent.create.mockRejectedValue(uniqueViolation());

      await expect(handleWebhook(Buffer.from('{}'), {})).resolves.toEqual({
        received: true,
      });
      expect(db.subscription.update).not.toHaveBeenCalled();
      expect(mocks.auditEvent).not.toHaveBeenCalled();
    });

    it('never lets an older event overwrite a newer state', async () => {
      provider.parseWebhook.mockReturnValue({
        ...event,
        subscription: { ...active, status: 'PENDING' },
        createdAt: new Date('2026-12-31T23:00:00.000Z'),
      });
      db.subscription.findUnique.mockResolvedValue(STORED);

      await handleWebhook(Buffer.from('{}'), {});
      expect(db.paymentEvent.create).toHaveBeenCalled();
      expect(db.subscription.update).not.toHaveBeenCalled();
    });

    it('stores a paid invoice against the subscription', async () => {
      provider.parseWebhook.mockReturnValue({
        eventId: 'evt_2',
        type: 'invoice.paid',
        createdAt: new Date(),
        invoice: {
          providerInvoiceId: 'inv_1',
          providerSubscriptionId: 'sub_1',
          providerPaymentId: 'pay_1',
          amountMinor: 99_900n,
          taxMinor: 15_239n,
          currency: 'INR',
          status: 'paid',
          periodStart: PERIOD_START,
          periodEnd: PERIOD_END,
          invoiceUrl: 'https://rzp.io/i/abc',
          paidAt: PERIOD_START,
        },
      });
      db.subscription.findUnique.mockResolvedValue({
        id: STORED.id,
        userId: user.id,
      });

      await handleWebhook(Buffer.from('{}'), {});
      expect(db.billingInvoice.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { providerInvoiceId: 'inv_1' },
          create: expect.objectContaining({
            subscriptionId: STORED.id,
            userId: user.id,
            amountMinor: 99_900n,
          }),
        }),
      );
    });

    describe('invoice period', () => {
      // Razorpay sends billing_start and billing_end as null on subscription
      // invoices.
      const paidInvoice = (paidAt: Date) => ({
        eventId: 'evt_3',
        type: 'invoice.paid',
        createdAt: paidAt,
        invoice: {
          providerInvoiceId: 'inv_1',
          providerSubscriptionId: 'sub_1',
          providerPaymentId: 'pay_1',
          amountMinor: 5_900n,
          taxMinor: 0n,
          currency: 'INR',
          status: 'paid',
          periodStart: null,
          periodEnd: null,
          invoiceUrl: 'https://rzp.io/i/abc',
          paidAt,
        },
      });
      const storedSubscription = {
        id: STORED.id,
        userId: user.id,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
      };

      it("takes the subscription's period when paid as that period started", async () => {
        provider.parseWebhook.mockReturnValue(
          paidInvoice(new Date(PERIOD_START.getTime() + 30_000)),
        );
        db.subscription.findUnique.mockResolvedValue(storedSubscription);

        await handleWebhook(Buffer.from('{}'), {});
        const call = db.billingInvoice.upsert.mock.calls[0][0];
        expect(call.create).toMatchObject({
          periodStart: PERIOD_START,
          periodEnd: PERIOD_END,
        });
        expect(call.update).toMatchObject({ periodStart: PERIOD_START });
      });

      it('leaves it to the charge when the stored period is an older one', async () => {
        // A renewal invoice that arrives before its subscription.charged: the
        // row still holds the month before.
        provider.parseWebhook.mockReturnValue(paidInvoice(PERIOD_END));
        db.subscription.findUnique.mockResolvedValue(storedSubscription);

        await handleWebhook(Buffer.from('{}'), {});
        const call = db.billingInvoice.upsert.mock.calls[0][0];
        expect(call.create).toMatchObject({
          periodStart: null,
          periodEnd: null,
        });
        // An update never clears a period a charge already set.
        expect(call.update).not.toHaveProperty('periodStart');
        expect(call.update).not.toHaveProperty('periodEnd');
      });

      it('sets the period on the invoice a charge paid', async () => {
        provider.parseWebhook.mockReturnValue({
          ...event,
          eventId: 'evt_4',
          type: 'subscription.charged',
          chargedInvoiceId: 'inv_1',
        });
        db.subscription.findUnique.mockResolvedValue(STORED);

        await handleWebhook(Buffer.from('{}'), {});
        expect(db.billingInvoice.updateMany).toHaveBeenCalledWith({
          where: { providerInvoiceId: 'inv_1' },
          data: { periodStart: PERIOD_START, periodEnd: PERIOD_END },
        });
      });

      it('sets no period on other subscription events', async () => {
        provider.parseWebhook.mockReturnValue({
          ...event,
          chargedInvoiceId: null,
        });
        db.subscription.findUnique.mockResolvedValue(STORED);

        await handleWebhook(Buffer.from('{}'), {});
        expect(db.billingInvoice.updateMany).not.toHaveBeenCalled();
      });
    });

    it('lets a bad signature through as the 400 the provider throws', async () => {
      provider.parseWebhook.mockImplementation(() => {
        throw new BadRequestException('Invalid webhook signature');
      });
      await expect(handleWebhook(Buffer.from('{}'), {})).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(db.paymentEvent.create).not.toHaveBeenCalled();
    });

    it('does not email when an unpaid checkout is replaced', async () => {
      provider.parseWebhook.mockReturnValue({
        ...event,
        subscription: { ...active, status: 'CANCELLED' },
      });
      db.subscription.findUnique.mockResolvedValue(STORED);
      await handleWebhook(Buffer.from('{}'), {});
      await settle();
      expect(mocks.send).not.toHaveBeenCalled();
    });
  });

  describe('subscribe', () => {
    const refusal = async (promise: Promise<unknown>) => {
      const error = await promise.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConflictException);
      return (error as ConflictException).getResponse();
    };

    it('refuses until the account type, phone number and billing details are set', async () => {
      mocks.loadAccountType.mockResolvedValue({ accountType: null });
      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'ACCOUNT_TYPE_REQUIRED',
      });

      mocks.loadAccountType.mockResolvedValue({ accountType: 'INDIVIDUAL' });
      mocks.loadPhoneNumber.mockResolvedValue(null);
      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'PHONE_REQUIRED',
      });

      mocks.loadPhoneNumber.mockResolvedValue(PHONE);
      db.billingCustomer.findUnique.mockResolvedValue(null);
      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'BILLING_DETAILS_REQUIRED',
      });
      expect(provider.createSubscription).not.toHaveBeenCalled();
    });

    it('refuses the master account and a price not on offer', async () => {
      mocks.isMaster.mockReturnValue(true);
      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'MASTER_ACCOUNT',
      });

      mocks.isMaster.mockReturnValue(false);
      db.billingPrice.findFirst.mockResolvedValue(null);
      await expect(subscribe(user, 'price-x')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses a second paid subscription', async () => {
      db.subscription.findFirst.mockResolvedValue({
        id: STORED.id,
        status: 'ACTIVE',
        priceId: PRICE.id,
        providerSubscriptionId: 'sub_1',
      });
      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'SUBSCRIPTION_EXISTS',
      });
    });

    it('reuses an unpaid checkout for the same price', async () => {
      db.subscription.findFirst.mockResolvedValue({
        id: STORED.id,
        status: 'CREATED',
        priceId: PRICE.id,
        providerSubscriptionId: 'sub_1',
      });
      await expect(subscribe(user, PRICE.id)).resolves.toMatchObject({
        subscriptionId: STORED.id,
        providerSubscriptionId: 'sub_1',
      });
      expect(provider.createSubscription).not.toHaveBeenCalled();
    });

    it('creates the subscription at the provider, then the row and its audit', async () => {
      provider.createSubscription.mockResolvedValue({
        ...active,
        status: 'CREATED',
        currentPeriodStart: null,
        currentPeriodEnd: null,
      });
      db.subscription.create.mockResolvedValue({
        id: 'subscription-2',
        providerSubscriptionId: 'sub_1',
      });

      await expect(subscribe(user, PRICE.id)).resolves.toEqual({
        subscriptionId: 'subscription-2',
        provider: 'RAZORPAY',
        providerSubscriptionId: 'sub_1',
        keyId: 'rzp_test_abc',
        planName: 'Pro',
        period: 'MONTHLY',
        amountMinor: 99_900,
        currency: 'INR',
        prefill: { name: user.name, email: user.email, contact: PHONE },
      });
      expect(provider.createSubscription).toHaveBeenCalledWith({
        providerPlanId: 'plan_1',
        providerCustomerId: 'cust_1',
        period: 'MONTHLY',
        userId: user.id,
        priceId: PRICE.id,
      });
      expect(mocks.auditEvent).toHaveBeenCalledWith(
        user.id,
        'subscription.created',
        null,
        {
          subscriptionId: 'subscription-2',
          planCode: 'pro',
          priceId: PRICE.id,
        },
        db,
      );
    });

    it('cancels its own provider subscription when another request won', async () => {
      provider.createSubscription.mockResolvedValue({
        ...active,
        status: 'CREATED',
      });
      provider.cancelSubscription.mockResolvedValue(active);
      db.subscription.create.mockRejectedValue(uniqueViolation());

      await expect(refusal(subscribe(user, PRICE.id))).resolves.toMatchObject({
        code: 'SUBSCRIPTION_EXISTS',
      });
      expect(provider.cancelSubscription).toHaveBeenCalledWith('sub_1', false);
    });
  });

  describe('saveBillingDetails', () => {
    const saved = { gstin: null, billingState: '27', updatedAt: new Date() };

    it('refuses without a phone number, before calling the provider', async () => {
      mocks.loadPhoneNumber.mockResolvedValue(null);
      const error = await saveBillingDetails(user, {
        billingState: '27',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'PHONE_REQUIRED',
      });
      expect(provider.createCustomer).not.toHaveBeenCalled();
    });

    it('creates the customer with the phone number the first time', async () => {
      db.billingCustomer.findUnique.mockResolvedValue(null);
      provider.createCustomer.mockResolvedValue({
        providerCustomerId: 'cust_2',
      });
      db.billingCustomer.upsert.mockResolvedValue(saved);

      await expect(
        saveBillingDetails(user, { billingState: '27' }),
      ).resolves.toEqual(saved);
      expect(provider.createCustomer).toHaveBeenCalledWith({
        name: user.name,
        email: user.email,
        contact: PHONE,
        gstin: null,
        userId: user.id,
      });
      expect(db.billingCustomer.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ providerCustomerId: 'cust_2' }),
        }),
      );
    });

    it('updates the existing customer, so a new phone number reaches it', async () => {
      db.billingCustomer.upsert.mockResolvedValue(saved);

      await saveBillingDetails(user, { billingState: '27' });
      expect(provider.createCustomer).not.toHaveBeenCalled();
      expect(provider.updateCustomer).toHaveBeenCalledWith('cust_1', {
        name: user.name,
        email: user.email,
        contact: PHONE,
        gstin: null,
      });
    });

    it("refuses a GSTIN whose state isn't the billing state", async () => {
      await expect(
        saveBillingDetails(user, {
          billingState: '29',
          gstin: '27AAPFU0939F1ZV',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(provider.updateCustomer).not.toHaveBeenCalled();
    });
  });

  describe('verifyCheckout', () => {
    const proof = {
      paymentId: 'pay_1',
      subscriptionId: 'sub_1',
      signature: 'x',
    };

    it('refuses a wrong signature before anything else', async () => {
      provider.verifyCheckout.mockReturnValue(false);
      await expect(verifyCheckout(user, proof)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(provider.fetchSubscription).not.toHaveBeenCalled();
    });

    it("refuses someone else's subscription", async () => {
      provider.verifyCheckout.mockReturnValue(true);
      db.subscription.findFirst.mockResolvedValue(null);
      await expect(verifyCheckout(user, proof)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(db.subscription.findFirst).toHaveBeenCalledWith({
        where: { userId: user.id, providerSubscriptionId: 'sub_1' },
        select: { id: true },
      });
    });

    it("applies the state read from the provider, not the browser's", async () => {
      provider.verifyCheckout.mockReturnValue(true);
      db.subscription.findFirst.mockResolvedValueOnce({ id: STORED.id });
      provider.fetchSubscription.mockResolvedValue(active);
      db.subscription.findUnique.mockResolvedValue({
        ...STORED,
        providerStateAt: new Date(Date.now() - 60_000),
      });
      db.billingCustomer.findUnique.mockResolvedValue(null);

      await verifyCheckout(user, proof);
      expect(provider.fetchSubscription).toHaveBeenCalledWith('sub_1');
      expect(db.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });
  });

  describe('cancelSubscription', () => {
    it('answers 404 without a live subscription', async () => {
      await expect(cancelSubscription(user)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('cancels at the end of the period, audits and emails', async () => {
      db.subscription.findFirst.mockResolvedValueOnce({
        id: STORED.id,
        status: 'ACTIVE',
        providerSubscriptionId: 'sub_1',
        cancelAtPeriodEnd: false,
        currentPeriodEnd: PERIOD_END,
        price: { ...PRICE },
      });
      provider.cancelSubscription.mockResolvedValue(active);
      db.subscription.findUnique.mockResolvedValue({
        ...STORED,
        status: 'ACTIVE',
      });

      await cancelSubscription(user);
      await settle();

      expect(provider.cancelSubscription).toHaveBeenCalledWith('sub_1', true);
      expect(db.subscription.update).toHaveBeenCalledWith({
        where: { id: STORED.id },
        data: { cancelAtPeriodEnd: true, cancelledAt: expect.any(Date) },
      });
      expect(mocks.auditEvent).toHaveBeenCalledWith(
        user.id,
        'subscription.cancel_requested',
        null,
        { subscriptionId: STORED.id, planCode: 'pro', source: 'user' },
        db,
      );
      expect(mocks.send.mock.calls[0][0]).toMatchObject({
        subject: 'Your Cipherion subscription was cancelled',
      });
    });
  });
});
