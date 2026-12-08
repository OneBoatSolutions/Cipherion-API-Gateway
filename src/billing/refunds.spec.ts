import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  BadGatewayException,
} from '@nestjs/common';
import {
  applyDisputeEvent,
  applyRefundEvent,
  createRefund,
} from './refunds.js';

const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  billingInvoice: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
  },
  billingRefund: {
    aggregate: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  billingDispute: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  billingAlert: {
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
  },
}));
const provider = vi.hoisted(() => ({
  provider: 'RAZORPAY',
  fetchPayment: vi.fn(),
  createRefund: vi.fn(),
  listPaymentRefunds: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  auditEvent: vi.fn(),
  confirmPassword: vi.fn(),
  isMaster: vi.fn(),
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  adminKeyOwner: vi.fn(),
  findMasterAccounts: vi.fn(),
  send: vi.fn(),
}));

vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    user: { findFirst: mocks.userFindFirst, findUnique: mocks.userFindUnique },
    accountProfile: { findUnique: vi.fn() },
  },
}));
vi.mock('../lib/mailer.js', () => ({ mailer: { send: mocks.send } }));
vi.mock('../cipseq/audit.js', () => ({ auditEvent: mocks.auditEvent }));
vi.mock('../cipseq/plan-limits.js', () => ({ isMaster: mocks.isMaster }));
vi.mock('../auth/password-check.js', () => ({
  confirmPassword: mocks.confirmPassword,
}));
vi.mock('../master/admin-keys.js', () => ({
  adminKeyOwner: mocks.adminKeyOwner,
  findMasterAccounts: mocks.findMasterAccounts,
}));
vi.mock('./razorpay.js', () => ({ billingProvider: () => provider }));

const MASTER = {
  id: 'master-1',
  name: 'Grace',
  email: 'grace@cipherion.test',
  emailVerified: true,
};
const PAYMENT = {
  providerPaymentId: 'pay_1',
  status: 'captured',
  captured: true,
  amountMinor: 29_700n,
  refundedMinor: 0n,
  currency: 'INR',
  method: 'upi',
  providerOrderId: 'order_1',
  providerInvoiceId: 'inv_1',
  createdAt: null,
};
const INVOICE = {
  id: 'invoice-1',
  userId: 'user-1',
  subscriptionId: 'subscription-1',
  currency: 'INR',
};
const REFUND = {
  providerRefundId: 'rfnd_1',
  providerPaymentId: 'pay_1',
  amountMinor: 29_700n,
  currency: 'INR',
  status: 'pending',
  receipt: '0190a0b0-0000-7000-8000-000000000001',
  createdAt: null,
};
const INPUT = {
  paymentId: 'pay_1',
  reason: 'PAID_AFTER_END' as const,
  approverEmail: MASTER.email,
  password: 'correct horse',
};
const ROW_ID = REFUND.receipt;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const code = async (promise: Promise<unknown>) => {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ConflictException);
  return ((error as ConflictException).getResponse() as { code: string }).code;
};

describe('refunds', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((work: (tx: typeof db) => unknown) =>
      work(db),
    );
    mocks.adminKeyOwner.mockResolvedValue({
      name: 'Dashboard',
      createdByUserId: MASTER.id,
    });
    mocks.userFindFirst.mockResolvedValue(MASTER);
    mocks.isMaster.mockReturnValue(true);
    mocks.findMasterAccounts.mockResolvedValue([MASTER]);
    mocks.userFindUnique.mockResolvedValue({ name: 'Ada', email: 'a@x.test' });
    provider.fetchPayment.mockResolvedValue(PAYMENT);
    provider.createRefund.mockResolvedValue(REFUND);
    db.billingInvoice.findFirst.mockResolvedValue(INVOICE);
    db.billingDispute.findFirst.mockResolvedValue(null);
    db.billingRefund.aggregate.mockResolvedValue({
      _sum: { amountMinor: null },
    });
    db.billingRefund.create.mockResolvedValue({
      id: ROW_ID,
      amountMinor: 29_700n,
    });
    db.billingRefund.findUniqueOrThrow.mockResolvedValue({
      id: ROW_ID,
      status: 'requested',
      providerRefundId: null,
      userId: 'user-1',
      amountMinor: 29_700n,
      providerPaymentId: 'pay_1',
      reason: 'PAID_AFTER_END',
      source: 'GATEWAY',
    });
    db.billingRefund.updateMany.mockResolvedValue({ count: 1 });
    db.billingAlert.createMany.mockResolvedValue({ count: 1 });
  });

  describe('createRefund', () => {
    it('records it, refunds with the row id as the receipt, and audits under the approver', async () => {
      await createRefund('key-1', INPUT);

      expect(mocks.confirmPassword).toHaveBeenCalledWith(
        MASTER.id,
        'correct horse',
      );
      expect(db.billingRefund.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'requested',
            amountMinor: 29_700n,
            userId: 'user-1',
            requestedByUserId: MASTER.id,
          }),
        }),
      );
      expect(provider.createRefund).toHaveBeenCalledWith({
        providerPaymentId: 'pay_1',
        amountMinor: 29_700n,
        receipt: ROW_ID,
        notes: { refundId: ROW_ID, userId: 'user-1' },
      });
      expect(db.billingRefund.update).toHaveBeenCalledWith({
        where: { id: ROW_ID },
        data: { status: 'pending', providerRefundId: 'rfnd_1' },
      });
      expect(mocks.auditEvent).toHaveBeenCalledWith(
        MASTER.id,
        'billing.refund_created',
        null,
        expect.objectContaining({ refundId: ROW_ID, keyName: 'Dashboard' }),
        db,
      );
      await settle();
      // The customer and the master account, once.
      expect(mocks.send).toHaveBeenCalledTimes(2);
    });

    it('resolves the alert it answers', async () => {
      db.billingAlert.findFirst.mockResolvedValue({ id: 'alert-1' });
      await createRefund('key-1', { ...INPUT, alertId: 'alert-1' });
      expect(db.billingAlert.updateMany).toHaveBeenCalledWith({
        where: { id: 'alert-1', resolvedAt: null },
        data: expect.objectContaining({ resolution: 'REFUNDED' }),
      });
    });

    it('sends nothing to Razorpay on a wrong password, or for an approver who is not a master', async () => {
      mocks.confirmPassword.mockRejectedValue(
        new ForbiddenException('Wrong password'),
      );
      await expect(createRefund('key-1', INPUT)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      mocks.confirmPassword.mockReset();
      mocks.isMaster.mockReturnValue(false);
      await expect(createRefund('key-1', INPUT)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.confirmPassword).not.toHaveBeenCalled();
      expect(provider.fetchPayment).not.toHaveBeenCalled();
      expect(provider.createRefund).not.toHaveBeenCalled();
    });

    it('refuses a payment never captured: the bank returns it', async () => {
      provider.fetchPayment.mockResolvedValue({
        ...PAYMENT,
        status: 'failed',
        captured: false,
      });
      await expect(code(createRefund('key-1', INPUT))).resolves.toBe(
        'PAYMENT_NOT_CAPTURED',
      );
    });

    it("answers 404 for a payment that isn't Cipherion's", async () => {
      db.billingInvoice.findFirst.mockResolvedValue(null);
      db.billingInvoice.findUnique.mockResolvedValue(null);
      await expect(createRefund('key-1', INPUT)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses a disputed payment', async () => {
      db.billingDispute.findFirst.mockResolvedValue({ id: 'dispute-1' });
      await expect(code(createRefund('key-1', INPUT))).resolves.toBe(
        'PAYMENT_DISPUTED',
      );
      expect(db.billingRefund.create).not.toHaveBeenCalled();
    });

    it('refuses more than is left, counting refunds made on Razorpay too', async () => {
      db.billingRefund.aggregate.mockResolvedValue({
        _sum: { amountMinor: 10_000n },
      });
      provider.fetchPayment.mockResolvedValue({
        ...PAYMENT,
        refundedMinor: 20_000n,
      });
      const error = await createRefund('key-1', {
        ...INPUT,
        amountMinor: 10_000,
      }).catch((caught: unknown) => caught);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'REFUND_EXCEEDS_PAYMENT',
        remainingMinor: 9_700,
      });
      expect(provider.createRefund).not.toHaveBeenCalled();
    });

    it('defaults to everything left', async () => {
      db.billingRefund.aggregate.mockResolvedValue({
        _sum: { amountMinor: 9_700n },
      });
      await createRefund('key-1', INPUT);
      expect(db.billingRefund.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amountMinor: 20_000n }),
        }),
      );
    });

    it('finds a refund whose answer was lost by its receipt, never asking twice', async () => {
      provider.createRefund.mockRejectedValue(
        new ServiceUnavailableException(),
      );
      provider.listPaymentRefunds.mockResolvedValue([
        { ...REFUND, providerRefundId: 'rfnd_other', receipt: 'other' },
        REFUND,
      ]);

      await createRefund('key-1', INPUT);

      expect(provider.createRefund).toHaveBeenCalledTimes(1);
      expect(db.billingRefund.update).toHaveBeenCalledWith({
        where: { id: ROW_ID },
        data: { status: 'pending', providerRefundId: 'rfnd_1' },
      });
    });

    it("answers 503 REFUND_UNCONFIRMED when it can't be found, leaving the row for the webhook", async () => {
      provider.createRefund.mockRejectedValue(
        new ServiceUnavailableException(),
      );
      provider.listPaymentRefunds.mockResolvedValue([]);

      const error = await createRefund('key-1', INPUT).catch(
        (caught: unknown) => caught,
      );
      expect(
        (error as ServiceUnavailableException).getResponse(),
      ).toMatchObject({ code: 'REFUND_UNCONFIRMED', refundId: ROW_ID });
      expect(db.billingRefund.updateMany).not.toHaveBeenCalled();
    });

    it('marks it failed when Razorpay refuses it', async () => {
      provider.createRefund.mockRejectedValue(new BadGatewayException());
      await expect(createRefund('key-1', INPUT)).rejects.toBeInstanceOf(
        BadGatewayException,
      );
      expect(db.billingRefund.updateMany).toHaveBeenCalledWith({
        where: { id: ROW_ID, status: 'requested' },
        data: { status: 'failed' },
      });
    });
  });

  describe('applyRefundEvent', () => {
    it('moves a gateway refund forward, found by its receipt', async () => {
      db.billingRefund.findUnique.mockResolvedValue(null);
      db.billingRefund.findFirst.mockResolvedValue({
        id: ROW_ID,
        userId: 'user-1',
        requestedByUserId: MASTER.id,
      });

      const result = await applyRefundEvent(db as never, {
        ...REFUND,
        status: 'processed',
      });

      expect(db.billingRefund.update).toHaveBeenCalledWith({
        where: { id: ROW_ID },
        data: expect.objectContaining({
          status: 'processed',
          providerRefundId: 'rfnd_1',
          processedAt: expect.any(Date),
        }),
      });
      expect(result).toEqual({ notify: ROW_ID, alert: null });
    });

    it('never moves a processed refund back to pending', async () => {
      db.billingRefund.findUnique.mockResolvedValue({
        id: ROW_ID,
        userId: 'user-1',
        requestedByUserId: MASTER.id,
      });
      db.billingRefund.findUniqueOrThrow.mockResolvedValue({
        status: 'processed',
        providerRefundId: 'rfnd_1',
      });
      await applyRefundEvent(db as never, REFUND);
      expect(db.billingRefund.update).not.toHaveBeenCalled();
    });

    it("records a refund made on Razorpay's dashboard", async () => {
      db.billingRefund.findUnique.mockResolvedValue(null);
      db.billingRefund.create.mockResolvedValue({ id: 'refund-2' });

      const result = await applyRefundEvent(db as never, {
        ...REFUND,
        receipt: null,
      });

      expect(db.billingRefund.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            source: 'PROVIDER_DASHBOARD',
            reason: 'OTHER',
            userId: 'user-1',
            invoiceId: 'invoice-1',
          }),
        }),
      );
      expect(result.notify).toBe('refund-2');
    });

    it('ignores a refund of a payment it does not know', async () => {
      db.billingRefund.findUnique.mockResolvedValue(null);
      db.billingInvoice.findFirst.mockResolvedValue(null);
      await expect(
        applyRefundEvent(db as never, { ...REFUND, receipt: 'not-a-uuid' }),
      ).resolves.toEqual({ notify: null, alert: null });
      expect(db.billingRefund.findFirst).not.toHaveBeenCalled();
      expect(db.billingRefund.create).not.toHaveBeenCalled();
    });

    it('raises an alert for a failed refund, and emails no customer', async () => {
      db.billingRefund.findUnique.mockResolvedValue({
        id: ROW_ID,
        userId: 'user-1',
        requestedByUserId: MASTER.id,
      });
      const result = await applyRefundEvent(db as never, {
        ...REFUND,
        status: 'failed',
      });
      expect(result.notify).toBeNull();
      expect(result.alert).toMatchObject({
        kind: 'REFUND_FAILED',
        subjectId: 'rfnd_1',
      });
    });
  });

  describe('applyDisputeEvent', () => {
    const DISPUTE = {
      providerDisputeId: 'disp_1',
      providerPaymentId: 'pay_1',
      amountMinor: 29_700n,
      currency: 'INR',
      status: 'open',
      reasonCode: 'chargeback',
      respondBy: new Date('2027-05-10T00:00:00.000Z'),
    };

    it('records it and raises one alert when it opens', async () => {
      db.billingDispute.findUnique.mockResolvedValue(null);
      const { alert } = await applyDisputeEvent(
        db as never,
        DISPUTE,
        new Date(),
      );
      expect(db.billingDispute.upsert).toHaveBeenCalled();
      expect(alert).toMatchObject({
        kind: 'DISPUTE',
        subjectId: 'disp_1',
        respondBy: DISPUTE.respondBy,
      });
    });

    it('raises another when it is lost, and none when it is won', async () => {
      db.billingDispute.findUnique.mockResolvedValue({
        providerStateAt: new Date(0),
      });
      await expect(
        applyDisputeEvent(
          db as never,
          { ...DISPUTE, status: 'lost' },
          new Date(),
        ),
      ).resolves.toMatchObject({ alert: { subjectId: 'disp_1:lost' } });
      await expect(
        applyDisputeEvent(
          db as never,
          { ...DISPUTE, status: 'won' },
          new Date(),
        ),
      ).resolves.toEqual({ alert: null });
    });

    it('ignores an older state', async () => {
      db.billingDispute.findUnique.mockResolvedValue({
        providerStateAt: new Date('2030-01-01T00:00:00.000Z'),
      });
      await applyDisputeEvent(db as never, DISPUTE, new Date());
      expect(db.billingDispute.upsert).not.toHaveBeenCalled();
    });
  });
});
