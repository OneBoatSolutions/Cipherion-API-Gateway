import {
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { confirmPassword } from '../auth/password-check.js';
import { refundEmail, refundNoticeEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import { isMaster } from '../cipseq/plan-limits.js';
import type { RefundReason, RefundSource } from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { type AlertInput, raiseAlert } from './alerts.js';
import {
  type Client,
  conflict,
  customerName,
  formatInr,
} from './billing-common.js';
import type {
  ProviderDispute,
  ProviderPayment,
  ProviderRefund,
} from './billing-provider.js';
import { adminKeyOwner, findMasterAccounts } from '../master/admin-keys.js';
import { billingProvider } from './razorpay.js';

// Refunds of captured payments, and the disputes (chargebacks) that block
// them. A refund is always a person's decision: an admin API key plus a master
// account's password. The row is written first, as `requested`, and its id is
// Razorpay's `receipt`: a lost answer is found again by listing the payment's
// refunds, never by asking twice. A refund moves money only; it never changes
// a plan. Never logs card, UPI, email or phone details: ids and amounts only.

const logger = new Logger('Refunds');

export const PAYMENT_NOT_CAPTURED = 'PAYMENT_NOT_CAPTURED';
export const PAYMENT_DISPUTED = 'PAYMENT_DISPUTED';
export const REFUND_EXCEEDS_PAYMENT = 'REFUND_EXCEEDS_PAYMENT';
export const REFUND_UNCONFIRMED = 'REFUND_UNCONFIRMED';

const LIST_MAX = 200;

// While a dispute is in one of these, the bank holds the money (or has taken
// it back): a refund as well would return it twice.
const BLOCKING_DISPUTE = ['open', 'under_review', 'lost'];

// A refund only moves forward: requested, then pending, then processed or
// failed.
const RANK: Record<string, number> = {
  requested: 0,
  pending: 1,
  processed: 2,
  failed: 2,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const lockPayment = (
  tx: Pick<typeof cipseqPrisma, '$executeRaw'>,
  providerPaymentId: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:payment:${providerPaymentId}`}::text, 0))`;

const REFUND_FIELDS = {
  id: true,
  providerRefundId: true,
  providerPaymentId: true,
  invoiceId: true,
  subscriptionId: true,
  userId: true,
  amountMinor: true,
  currency: true,
  status: true,
  reason: true,
  note: true,
  source: true,
  requestedByUserId: true,
  alertId: true,
  createdAt: true,
  processedAt: true,
} as const;

export interface RefundView {
  id: string;
  providerRefundId: string | null;
  providerPaymentId: string;
  invoiceId: string | null;
  subscriptionId: string | null;
  userId: string;
  amountMinor: number;
  currency: string;
  status: string;
  reason: RefundReason;
  note: string | null;
  source: RefundSource;
  requestedByUserId: string | null;
  alertId: string | null;
  createdAt: Date;
  processedAt: Date | null;
}

export const toRefundView = (row: {
  id: string;
  providerRefundId: string | null;
  providerPaymentId: string;
  invoiceId: string | null;
  subscriptionId: string | null;
  userId: string;
  amountMinor: bigint;
  currency: string;
  status: string;
  reason: RefundReason;
  note: string | null;
  source: RefundSource;
  requestedByUserId: string | null;
  alertId: string | null;
  createdAt: Date;
  processedAt: Date | null;
}): RefundView => ({ ...row, amountMinor: Number(row.amountMinor) });

export async function listRefunds(userId?: string): Promise<RefundView[]> {
  const rows = await cipseqPrisma.billingRefund.findMany({
    where: userId ? { userId } : {},
    orderBy: { createdAt: 'desc' },
    take: LIST_MAX,
    select: REFUND_FIELDS,
  });
  return rows.map(toRefundView);
}

// The invoice a payment paid, found by the payment's id or, for one whose
// webhook never came, by the invoice or order it names.
export async function invoiceForPayment(
  client: Pick<Client, 'billingInvoice'>,
  payment: Pick<
    ProviderPayment,
    'providerPaymentId' | 'providerInvoiceId' | 'providerOrderId'
  >,
) {
  const select = {
    id: true,
    userId: true,
    subscriptionId: true,
    currency: true,
  } as const;
  const byPayment = await client.billingInvoice.findFirst({
    where: { providerPaymentId: payment.providerPaymentId },
    select,
  });
  if (byPayment) {
    return byPayment;
  }
  if (payment.providerInvoiceId) {
    const byInvoice = await client.billingInvoice.findUnique({
      where: { providerInvoiceId: payment.providerInvoiceId },
      select,
    });
    if (byInvoice) {
      return byInvoice;
    }
  }
  return payment.providerOrderId
    ? client.billingInvoice.findFirst({
        where: { providerOrderId: payment.providerOrderId },
        select,
      })
    : null;
}

// A master account's password, on top of the admin API key. The same answer
// for an unknown approver as for a wrong password, so the route doesn't say
// which addresses are master accounts.
async function approve(email: string, password: string) {
  const approver = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true, name: true, email: true, emailVerified: true },
  });
  if (!approver || !isMaster(approver)) {
    throw new ForbiddenException('Wrong password');
  }
  await confirmPassword(approver.id, password);
  return approver;
}

export interface CreateRefundInput {
  paymentId: string;
  amountMinor?: number;
  reason: RefundReason;
  note?: string;
  alertId?: string;
  approverEmail: string;
  password: string;
}

export async function createRefund(
  keyId: string,
  input: CreateRefundInput,
): Promise<RefundView> {
  // The guard has just checked the key, so it exists.
  const key = await adminKeyOwner(keyId);
  if (!key) {
    throw new NotFoundException();
  }
  const approver = await approve(input.approverEmail, input.password);
  const provider = billingProvider();
  const payment = await provider.fetchPayment(input.paymentId);
  if (!payment.captured) {
    throw conflict(
      PAYMENT_NOT_CAPTURED,
      'This payment was never captured. Razorpay or the bank returns it by itself',
    );
  }
  const invoice = await invoiceForPayment(cipseqPrisma, payment);
  if (!invoice) {
    throw new NotFoundException('No Cipherion payment has that id');
  }

  const row = await cipseqPrisma.$transaction(async (tx) => {
    await lockPayment(tx, payment.providerPaymentId);
    const disputed = await tx.billingDispute.findFirst({
      where: {
        providerPaymentId: payment.providerPaymentId,
        status: { in: BLOCKING_DISPUTE },
      },
      select: { id: true },
    });
    if (disputed) {
      throw conflict(
        PAYMENT_DISPUTED,
        "This payment is disputed with the customer's bank. Answer the dispute on Razorpay's dashboard instead",
      );
    }
    const { _sum } = await tx.billingRefund.aggregate({
      where: {
        providerPaymentId: payment.providerPaymentId,
        status: { not: 'failed' },
      },
      _sum: { amountMinor: true },
    });
    // Razorpay's own count also has refunds made on its dashboard whose
    // webhook hasn't arrived.
    const recorded = _sum.amountMinor ?? 0n;
    const refunded =
      recorded > payment.refundedMinor ? recorded : payment.refundedMinor;
    const remaining = payment.amountMinor - refunded;
    const amount =
      input.amountMinor === undefined ? remaining : BigInt(input.amountMinor);
    if (amount <= 0n || amount > remaining) {
      throw conflict(
        REFUND_EXCEEDS_PAYMENT,
        remaining > 0n
          ? `At most ${formatInr(remaining)} of this payment can still be refunded`
          : 'This payment has been refunded in full',
        { remainingMinor: Number(remaining > 0n ? remaining : 0n) },
      );
    }
    if (input.alertId) {
      const alert = await tx.billingAlert.findFirst({
        where: { id: input.alertId, userId: invoice.userId },
        select: { id: true },
      });
      if (!alert) {
        throw new NotFoundException('No such alert for this customer');
      }
    }
    return tx.billingRefund.create({
      data: {
        provider: provider.provider,
        providerPaymentId: payment.providerPaymentId,
        invoiceId: invoice.id,
        subscriptionId: invoice.subscriptionId,
        userId: invoice.userId,
        amountMinor: amount,
        currency: payment.currency,
        status: 'requested',
        reason: input.reason,
        note: input.note ?? null,
        source: 'GATEWAY',
        requestedByUserId: approver.id,
        alertId: input.alertId ?? null,
      },
      select: { id: true, amountMinor: true },
    });
  });

  let refund: ProviderRefund;
  try {
    refund = await provider.createRefund({
      providerPaymentId: payment.providerPaymentId,
      amountMinor: row.amountMinor,
      receipt: row.id,
      notes: { refundId: row.id, userId: invoice.userId },
    });
  } catch (error) {
    if (!(error instanceof ServiceUnavailableException)) {
      // Refused: nothing was refunded.
      await cipseqPrisma.billingRefund.updateMany({
        where: { id: row.id, status: 'requested' },
        data: { status: 'failed' },
      });
      logger.error(`Refund ${row.id} refused by the provider`);
      throw error;
    }
    // No answer: it may have gone through. Looked up by the receipt, never
    // asked again.
    const found = await provider
      .listPaymentRefunds(payment.providerPaymentId)
      .then((refunds) => refunds.find(({ receipt }) => receipt === row.id))
      .catch(() => undefined);
    if (!found) {
      logger.error(`Refund ${row.id}: no answer from the provider`);
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        code: REFUND_UNCONFIRMED,
        refundId: row.id,
        message:
          "Razorpay didn't answer, so it isn't known yet whether the refund was made. Don't refund again: its webhook updates refund " +
          row.id +
          ', or check it on Razorpay',
      });
    }
    refund = found;
  }

  await cipseqPrisma.$transaction(async (tx) => {
    await lockPayment(tx, payment.providerPaymentId);
    await advance(tx, row.id, refund);
    await auditEvent(
      approver.id,
      'billing.refund_created',
      null,
      {
        refundId: row.id,
        providerPaymentId: payment.providerPaymentId,
        providerRefundId: refund.providerRefundId,
        invoiceId: invoice.id,
        amountMinor: String(row.amountMinor),
        status: refund.status,
        reason: input.reason,
        source: 'GATEWAY',
        alertId: input.alertId ?? null,
        keyId,
        keyName: key.name,
      },
      tx,
    );
    if (input.alertId) {
      await tx.billingAlert.updateMany({
        where: { id: input.alertId, resolvedAt: null },
        data: {
          resolution: 'REFUNDED',
          resolutionNote: `Refund ${row.id}`,
          resolvedAt: new Date(),
          resolvedByUserId: approver.id,
        },
      });
    }
  });
  logger.log(`Refund ${row.id} created for user ${invoice.userId}`);
  notifyRefund(row.id, { approverName: approver.name, keyName: key.name });
  const view = await cipseqPrisma.billingRefund.findUniqueOrThrow({
    where: { id: row.id },
    select: REFUND_FIELDS,
  });
  return toRefundView(view);
}

// Moves a refund row forward to the provider's state. Returns whether it
// changed, and whether it just failed.
async function advance(
  tx: Pick<Client, 'billingRefund'>,
  id: string,
  refund: ProviderRefund,
): Promise<{ changed: boolean; failed: boolean }> {
  const current = await tx.billingRefund.findUniqueOrThrow({
    where: { id },
    select: { status: true, providerRefundId: true },
  });
  const forward =
    (RANK[refund.status] ?? -1) > (RANK[current.status] ?? -1) ||
    (refund.status === current.status && !current.providerRefundId);
  if (!forward) {
    return { changed: false, failed: false };
  }
  await tx.billingRefund.update({
    where: { id },
    data: {
      status: refund.status,
      providerRefundId: refund.providerRefundId,
      ...(refund.status === 'processed' ? { processedAt: new Date() } : {}),
    },
  });
  return {
    changed: current.status !== refund.status,
    failed: refund.status === 'failed' && current.status !== 'failed',
  };
}

export interface RefundEventResult {
  // To email about after the commit, if not done yet.
  notify: string | null;
  alert: AlertInput | null;
}

// refund.created, refund.processed or refund.failed, inside the webhook's
// transaction. A refund made on Razorpay's dashboard is recorded the first
// time it's seen; one for a payment the gateway doesn't know (another product
// on the same Razorpay account) is ignored.
export async function applyRefundEvent(
  tx: Client,
  refund: ProviderRefund,
): Promise<RefundEventResult> {
  await lockPayment(tx, refund.providerPaymentId);
  let row = await tx.billingRefund.findUnique({
    where: { providerRefundId: refund.providerRefundId },
    select: { id: true, userId: true, requestedByUserId: true },
  });
  if (!row && refund.receipt && UUID.test(refund.receipt)) {
    row = await tx.billingRefund.findFirst({
      where: {
        id: refund.receipt,
        providerPaymentId: refund.providerPaymentId,
      },
      select: { id: true, userId: true, requestedByUserId: true },
    });
  }
  if (!row) {
    const invoice = await invoiceForPayment(tx, {
      providerPaymentId: refund.providerPaymentId,
      providerInvoiceId: null,
      providerOrderId: null,
    });
    if (!invoice) {
      logger.warn('Refund for a payment the gateway does not know, ignored');
      return { notify: null, alert: null };
    }
    const created = await tx.billingRefund.create({
      data: {
        provider: 'RAZORPAY',
        providerRefundId: refund.providerRefundId,
        providerPaymentId: refund.providerPaymentId,
        invoiceId: invoice.id,
        subscriptionId: invoice.subscriptionId,
        userId: invoice.userId,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        status: refund.status,
        reason: 'OTHER',
        source: 'PROVIDER_DASHBOARD',
        ...(refund.status === 'processed' ? { processedAt: new Date() } : {}),
      },
      select: { id: true },
    });
    await auditEvent(
      invoice.userId,
      'billing.refund_created',
      null,
      {
        refundId: created.id,
        providerPaymentId: refund.providerPaymentId,
        providerRefundId: refund.providerRefundId,
        invoiceId: invoice.id,
        amountMinor: String(refund.amountMinor),
        status: refund.status,
        source: 'PROVIDER_DASHBOARD',
      },
      tx,
    );
    return {
      notify: created.id,
      alert:
        refund.status === 'failed'
          ? await refundFailedAlert(tx, refund, invoice.userId)
          : null,
    };
  }
  const { changed, failed } = await advance(tx, row.id, refund);
  if (changed) {
    await auditEvent(
      row.requestedByUserId ?? row.userId,
      'billing.refund_updated',
      null,
      {
        refundId: row.id,
        providerPaymentId: refund.providerPaymentId,
        providerRefundId: refund.providerRefundId,
        amountMinor: String(refund.amountMinor),
        status: refund.status,
        source: row.requestedByUserId ? 'GATEWAY' : 'PROVIDER_DASHBOARD',
      },
      tx,
    );
  }
  return {
    // A gateway refund whose answer was lost is emailed about now.
    notify: failed ? null : row.id,
    alert: failed ? await refundFailedAlert(tx, refund, row.userId) : null,
  };
}

const refundFailedAlert = (
  tx: Client,
  refund: ProviderRefund,
  userId: string,
) =>
  raiseAlert(tx, {
    kind: 'REFUND_FAILED',
    detail: 'refund_failed',
    subjectId: refund.providerRefundId,
    userId,
    providerPaymentId: refund.providerPaymentId,
    amountMinor: refund.amountMinor,
    currency: refund.currency,
  });

// After the commit, once per refund: the customer and the master accounts.
// A failed refund is never emailed to the customer.
export function notifyRefund(
  refundId: string | null,
  by?: { approverName: string; keyName: string },
): void {
  if (!refundId) {
    return;
  }
  void (async () => {
    const { count } = await cipseqPrisma.billingRefund.updateMany({
      where: { id: refundId, notifiedAt: null, status: { not: 'failed' } },
      data: { notifiedAt: new Date() },
    });
    if (count === 0) {
      return;
    }
    const refund = await cipseqPrisma.billingRefund.findUniqueOrThrow({
      where: { id: refundId },
      select: {
        userId: true,
        amountMinor: true,
        providerPaymentId: true,
        reason: true,
        source: true,
      },
    });
    const amount = formatInr(refund.amountMinor);
    const user = await prisma.user.findUnique({
      where: { id: refund.userId },
      select: { name: true, email: true },
    });
    if (user) {
      mailer.send(
        refundEmail(user, {
          amount,
          providerPaymentId: refund.providerPaymentId,
        }),
        refund.userId,
      );
    }
    const customer = await customerName(refund.userId);
    const gateway = refund.source === 'GATEWAY';
    for (const master of await findMasterAccounts()) {
      mailer.send(
        refundNoticeEmail(master, {
          customer,
          amount,
          providerPaymentId: refund.providerPaymentId,
          reason: gateway
            ? refund.reason.toLowerCase().replaceAll('_', ' ')
            : null,
          approvedBy:
            gateway && by
              ? { name: by.approverName, keyName: by.keyName }
              : null,
        }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email about refund ${refundId}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}

export interface DisputeEventResult {
  alert: AlertInput | null;
}

// payment.dispute.*, inside the webhook's transaction. Recorded, and the
// master accounts alerted when it opens, needs an answer, or is lost. Never
// answered from here.
export async function applyDisputeEvent(
  tx: Client,
  dispute: ProviderDispute,
  at: Date,
): Promise<DisputeEventResult> {
  await lockPayment(tx, dispute.providerPaymentId);
  const invoice = await invoiceForPayment(tx, {
    providerPaymentId: dispute.providerPaymentId,
    providerInvoiceId: null,
    providerOrderId: null,
  });
  if (!invoice) {
    logger.warn('Dispute for a payment the gateway does not know, ignored');
    return { alert: null };
  }
  const existing = await tx.billingDispute.findUnique({
    where: { providerDisputeId: dispute.providerDisputeId },
    select: { providerStateAt: true },
  });
  if (existing && at.getTime() < existing.providerStateAt.getTime()) {
    return { alert: null };
  }
  const data = {
    status: dispute.status,
    amountMinor: dispute.amountMinor,
    currency: dispute.currency,
    reasonCode: dispute.reasonCode,
    respondBy: dispute.respondBy,
    providerStateAt: at,
  };
  await tx.billingDispute.upsert({
    where: { providerDisputeId: dispute.providerDisputeId },
    create: {
      ...data,
      provider: 'RAZORPAY',
      providerDisputeId: dispute.providerDisputeId,
      providerPaymentId: dispute.providerPaymentId,
      userId: invoice.userId,
      invoiceId: invoice.id,
    },
    update: data,
  });
  logger.log(
    `Dispute ${dispute.providerDisputeId} for user ${invoice.userId}: ${dispute.status}`,
  );
  // One alert for opening, and one more if it's lost.
  const subject =
    dispute.status === 'lost'
      ? `${dispute.providerDisputeId}:lost`
      : dispute.status === 'open' || dispute.status === 'under_review'
        ? dispute.providerDisputeId
        : null;
  if (!subject) {
    return { alert: null };
  }
  const alert = await raiseAlert(tx, {
    kind: 'DISPUTE',
    detail: `dispute_${dispute.status}`,
    subjectId: subject,
    userId: invoice.userId,
    subscriptionId: invoice.subscriptionId,
    invoiceId: invoice.id,
    providerPaymentId: dispute.providerPaymentId,
    amountMinor: dispute.amountMinor,
    currency: dispute.currency,
    respondBy: dispute.respondBy,
  });
  return { alert };
}
