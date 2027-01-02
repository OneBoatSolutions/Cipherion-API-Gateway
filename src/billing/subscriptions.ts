import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { auditEvent } from '../cipseq/audit.js';
import {
  effectivePlan,
  isMaster,
  UNLIMITED_PLAN,
} from '../cipseq/plan-limits.js';
import { loadAccountType } from '../dashboard/account-type.js';
import { Prisma } from '../generated/cipseq/client.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import {
  ACCOUNT_TYPE_MISMATCH,
  ACCOUNT_TYPE_REQUIRED,
  afterChange,
  BILLING_DETAILS_REQUIRED,
  type BillingUser,
  type Client,
  conflict,
  ENDED,
  isUniqueViolation,
  LIVE,
  requirePhoneNumber,
  sendSubscriptionEmail,
  type StateChange,
  SUBSCRIPTION_EXISTS,
} from './billing-common.js';
import type {
  BillingDetailsDto,
  BillingSummaryResponse,
  CheckoutResponse,
  InvoiceResponse,
  SubscriptionResponse,
} from './billing.dto.js';
import type {
  CheckoutProof,
  OrderPaymentProof,
  ProviderEvent,
  ProviderInvoice,
  ProviderSubscriptionState,
} from './billing-provider.js';
import {
  afterInvoiceOutcome,
  applyInvoiceState,
  cancelInvoiceSubscription,
  endUnpaidSubscription,
  firstInvoiceOf,
  INVOICE_VIEW_FIELDS,
  subscribeByInvoice,
  toInvoiceView,
} from './company-billing.js';
import { type AlertInput, notifyAlert, raiseAlert } from './alerts.js';
import { clearPaidPlanCache } from './paid-plan.js';
import { billingProvider, razorpayConfig } from './razorpay.js';
import {
  applyDisputeEvent,
  applyRefundEvent,
  invoiceForPayment,
  notifyRefund,
} from './refunds.js';
import { countSeatsUsed } from './seats.js';

// A user's subscription. Its state changes only from the provider's own word:
// a signed webhook, or a fetch from the provider's API after checkout. What
// the browser says is never trusted. The KMS rule applies here too: the
// provider is called first, outside any transaction, then the row commits
// with its audit row. Company plans, paid by invoice, are in
// company-billing.ts.

const logger = new Logger('Billing');

export {
  ACCOUNT_TYPE_MISMATCH,
  ACCOUNT_TYPE_REQUIRED,
  BILLING_DETAILS_REQUIRED,
  type BillingUser,
  SUBSCRIPTION_EXISTS,
};
export { PHONE_REQUIRED } from './billing-common.js';

const INVOICE_LIST_MAX = 100;

const alreadyPaid = () =>
  conflict(
    SUBSCRIPTION_EXISTS,
    'Your earlier payment went through, so that plan is now active. Reload to see it',
  );

const SUBSCRIPTION_FIELDS = {
  id: true,
  userId: true,
  status: true,
  collection: true,
  seats: true,
  nextSeats: true,
  paymentTermsDays: true,
  providerSubscriptionId: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  cancelledAt: true,
  endedAt: true,
  providerStateAt: true,
  createdAt: true,
  price: {
    select: {
      id: true,
      period: true,
      currency: true,
      amountMinor: true,
      plan: { select: { code: true, name: true } },
    },
  },
} as const;

type SubscriptionRow = Prisma.SubscriptionGetPayload<{
  select: typeof SUBSCRIPTION_FIELDS;
}>;

const toSubscription = (row: SubscriptionRow): SubscriptionResponse => ({
  id: row.id,
  status: row.status,
  planCode: row.price.plan.code,
  planName: row.price.plan.name,
  period: row.price.period,
  amountMinor: Number(row.price.amountMinor),
  currency: row.price.currency,
  collection: row.collection,
  seats: row.seats,
  nextSeats: row.nextSeats,
  paymentTermsDays: row.paymentTermsDays,
  currentPeriodStart: row.currentPeriodStart,
  currentPeriodEnd: row.currentPeriodEnd,
  cancelAtPeriodEnd: row.cancelAtPeriodEnd,
  cancelledAt: row.cancelledAt,
  endedAt: row.endedAt,
  createdAt: row.createdAt,
});

export async function billingSummary(
  user: BillingUser,
): Promise<BillingSummaryResponse> {
  const master = isMaster(user);
  const [plan, subscription, details] = await Promise.all([
    master ? null : effectivePlan(user.id),
    cipseqPrisma.subscription.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: SUBSCRIPTION_FIELDS,
    }),
    cipseqPrisma.billingCustomer.findUnique({
      where: { userId: user.id },
      select: { gstin: true, billingState: true, updatedAt: true },
    }),
  ]);
  const seatsMax = plan?.seats ?? null;
  const config = razorpayConfig();
  return {
    available: config !== null,
    keyId: config?.keyId ?? null,
    seats:
      seatsMax === null
        ? null
        : {
            max: seatsMax,
            used: await countSeatsUsed(cipseqPrisma, user.id),
          },
    // A master's reads as unlimited: users are never told masters exist.
    plan: {
      code: plan?.code ?? UNLIMITED_PLAN.code,
      name: plan?.name ?? UNLIMITED_PLAN.name,
      status: plan?.paid?.status ?? null,
      currentPeriodEnd: plan?.paid?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: plan?.paid?.cancelAtPeriodEnd ?? false,
    },
    subscription: subscription ? toSubscription(subscription) : null,
    details,
  };
}

// Creates the provider's customer the first time, and otherwise updates it, so
// invoices carry the current GSTIN, name, email and phone number.
export async function saveBillingDetails(
  user: BillingUser,
  { gstin, billingState }: BillingDetailsDto,
) {
  const gst = gstin ?? null;
  if (gst && gst.slice(0, 2) !== billingState) {
    throw new BadRequestException(
      "The GSTIN's first two digits must be the billing state code",
    );
  }
  const provider = billingProvider();
  const contact = await requirePhoneNumber(user.id);
  const existing = await cipseqPrisma.billingCustomer.findUnique({
    where: { userId: user.id },
    select: { providerCustomerId: true },
  });
  const customer = { name: user.name, email: user.email, contact, gstin: gst };
  let providerCustomerId = existing?.providerCustomerId;
  if (!providerCustomerId) {
    ({ providerCustomerId } = await provider.createCustomer({
      ...customer,
      userId: user.id,
    }));
  } else {
    await provider.updateCustomer(providerCustomerId, customer);
  }
  return cipseqPrisma.billingCustomer.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      provider: provider.provider,
      providerCustomerId,
      gstin: gst,
      billingState,
    },
    update: { gstin: gst, billingState },
    select: { gstin: true, billingState: true, updatedAt: true },
  });
}

export async function subscribe(
  user: BillingUser,
  priceId: string,
  seats?: number,
): Promise<CheckoutResponse> {
  const provider = billingProvider();
  if (isMaster(user)) {
    throw conflict(
      'NO_LIMITS',
      'Your account has no limits and needs no subscription',
    );
  }
  const { accountType } = await loadAccountType(user.id);
  if (!accountType) {
    throw conflict(
      ACCOUNT_TYPE_REQUIRED,
      'Choose an individual or company account before subscribing',
    );
  }
  const contact = await requirePhoneNumber(user.id);
  const customer = await cipseqPrisma.billingCustomer.findUnique({
    where: { userId: user.id },
    select: { providerCustomerId: true },
  });
  if (!customer) {
    throw conflict(
      BILLING_DETAILS_REQUIRED,
      'Enter your billing state (and GSTIN, if any) before subscribing',
    );
  }
  // A negotiated price is offered only to its own account.
  const price = await cipseqPrisma.billingPrice.findFirst({
    where: {
      id: priceId,
      active: true,
      plan: { active: true },
      OR: [{ forUserId: null }, { forUserId: user.id }],
    },
    select: {
      id: true,
      period: true,
      currency: true,
      amountMinor: true,
      collection: true,
      providerPlanId: true,
      plan: { select: { code: true, name: true, accountType: true } },
    },
  });
  if (!price) {
    throw new NotFoundException('No such price on offer');
  }
  if (price.plan.accountType !== accountType) {
    throw conflict(
      ACCOUNT_TYPE_MISMATCH,
      price.plan.accountType === 'COMPANY'
        ? 'This plan is for company accounts'
        : 'This plan is for individual accounts',
    );
  }
  const byInvoice = price.collection === 'INVOICE';
  // Company plans are per seat; an individual plan is one seat.
  const wanted = byInvoice ? (seats ?? 0) : 1;
  if (byInvoice && wanted < 1) {
    throw new BadRequestException('Choose how many seats to pay for');
  }
  const base = {
    provider: provider.provider,
    keyId: provider.publicKey,
    planName: price.plan.name,
    period: price.period,
    currency: price.currency,
    prefill: { name: user.name, email: user.email, contact },
  };
  const autopayCheckout = (row: {
    id: string;
    providerSubscriptionId: string | null;
  }): CheckoutResponse => ({
    ...base,
    subscriptionId: row.id,
    collection: 'AUTOPAY',
    providerSubscriptionId: row.providerSubscriptionId,
    seats: 1,
    amountMinor: Number(price.amountMinor),
    invoice: null,
  });
  const invoiceCheckout = (
    subscriptionId: string,
    invoice: Awaited<ReturnType<typeof firstInvoiceOf>> & object,
  ): CheckoutResponse => ({
    ...base,
    subscriptionId,
    collection: 'INVOICE',
    providerSubscriptionId: null,
    seats: invoice.seats ?? wanted,
    amountMinor: invoice.amountMinor,
    invoice,
  });

  const live = await cipseqPrisma.subscription.findFirst({
    where: { userId: user.id, status: { in: LIVE } },
    select: {
      id: true,
      status: true,
      priceId: true,
      collection: true,
      seats: true,
      providerSubscriptionId: true,
    },
  });
  if (live) {
    // Checkout opened and closed again: the same one is reused, or replaced
    // when another price (or seat count) is chosen.
    if (live.status !== 'CREATED') {
      throw conflict(
        SUBSCRIPTION_EXISTS,
        'You already have a subscription. Cancel it, and subscribe again after it ends',
      );
    }
    if (live.priceId === price.id && live.seats === wanted) {
      if (live.collection === 'AUTOPAY') {
        return autopayCheckout(live);
      }
      const unpaid = await firstInvoiceOf(live.id);
      if (unpaid) {
        return invoiceCheckout(live.id, unpaid);
      }
    }
    // Asked first: it may have been paid in another tab, with the webhook
    // still on its way. Then it's applied, and nothing is cancelled.
    if (live.collection === 'AUTOPAY') {
      const current = await provider.fetchSubscription(
        live.providerSubscriptionId!,
      );
      if (!ENDED.includes(current.status) && current.status !== 'CREATED') {
        await applySubscriptionState(current, new Date(), 'checkout');
        throw alreadyPaid();
      }
      const state =
        current.status === 'CREATED'
          ? await provider.cancelSubscription(
              live.providerSubscriptionId!,
              false,
            )
          : current;
      // Paid in the moment between: applyState raises the alert.
      await applySubscriptionState(state, new Date(), 'user');
    } else if ((await endUnpaidSubscription(live.id, user.id)) === 'paid') {
      throw alreadyPaid();
    }
  }

  if (byInvoice) {
    const { subscriptionId, invoice } = await subscribeByInvoice({
      userId: user.id,
      providerCustomerId: customer.providerCustomerId,
      price,
      seats: wanted,
      paymentTermsDays: 0,
      actorUserId: user.id,
    });
    return invoiceCheckout(subscriptionId, invoice);
  }

  const state = await provider.createSubscription({
    providerPlanId: price.providerPlanId!,
    providerCustomerId: customer.providerCustomerId,
    period: price.period,
    userId: user.id,
    priceId: price.id,
  });
  try {
    const row = await cipseqPrisma.$transaction(async (tx) => {
      const created = await tx.subscription.create({
        data: {
          userId: user.id,
          priceId: price.id,
          provider: provider.provider,
          providerSubscriptionId: state.providerSubscriptionId,
          status: state.status,
          currentPeriodStart: state.currentPeriodStart,
          currentPeriodEnd: state.currentPeriodEnd,
          providerStateAt: new Date(),
        },
        select: { id: true, providerSubscriptionId: true },
      });
      await auditEvent(
        user.id,
        'subscription.created',
        null,
        {
          subscriptionId: created.id,
          planCode: price.plan.code,
          priceId: price.id,
        },
        tx,
      );
      return created;
    });
    logger.log(`Subscription ${row.id} created for user ${user.id}`);
    return autopayCheckout(row);
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    // Another request made one at the same moment. This one is never used.
    await provider
      .cancelSubscription(state.providerSubscriptionId, false)
      .catch(() => undefined);
    throw conflict(
      SUBSCRIPTION_EXISTS,
      'A subscription was started at the same time. Reload and try again',
    );
  }
}

// After Razorpay Checkout succeeds. The signature proves the payment belongs to
// this subscription; the state itself is read from Razorpay, so the user sees
// their plan without waiting for the webhook.
export async function verifyCheckout(
  user: BillingUser,
  proof: CheckoutProof,
): Promise<BillingSummaryResponse> {
  const provider = billingProvider();
  if (!provider.verifyCheckout(proof)) {
    throw new BadRequestException('The payment signature does not match');
  }
  const row = await cipseqPrisma.subscription.findFirst({
    where: { userId: user.id, providerSubscriptionId: proof.subscriptionId },
    select: { id: true },
  });
  if (!row) {
    throw new NotFoundException('No such subscription');
  }
  const state = await provider.fetchSubscription(proof.subscriptionId);
  await applySubscriptionState(state, new Date(), 'checkout');
  return billingSummary(user);
}

// After Razorpay Checkout pays an invoice (a company plan's period or seats).
// The signature proves the payment is for that order; the invoice itself is
// read from Razorpay, and the webhook does the same on its own.
export async function verifyInvoicePayment(
  user: BillingUser,
  proof: OrderPaymentProof,
): Promise<BillingSummaryResponse> {
  const provider = billingProvider();
  if (!provider.verifyOrderPayment(proof)) {
    throw new BadRequestException('The payment signature does not match');
  }
  const row = await cipseqPrisma.billingInvoice.findFirst({
    where: { userId: user.id, providerOrderId: proof.orderId },
    select: { providerInvoiceId: true },
  });
  if (!row) {
    throw new NotFoundException('No such invoice');
  }
  const invoice = await provider.fetchInvoice(row.providerInvoiceId);
  const outcome = await cipseqPrisma.$transaction((tx) =>
    applyInvoiceState(tx, invoice, 'checkout'),
  );
  afterInvoiceOutcome(outcome);
  return billingSummary(user);
}

export async function cancelSubscription(
  user: BillingUser,
): Promise<BillingSummaryResponse> {
  const live = await cipseqPrisma.subscription.findFirst({
    where: {
      userId: user.id,
      status: { in: ['AUTHENTICATED', 'ACTIVE', 'PENDING'] },
    },
    select: SUBSCRIPTION_FIELDS,
  });
  if (!live) {
    throw new NotFoundException('No subscription to cancel');
  }
  if (live.cancelAtPeriodEnd) {
    return billingSummary(user);
  }
  if (live.collection === 'INVOICE') {
    await cancelInvoiceSubscription(live.id, user.id, live.price.plan.code);
    logger.log(`Subscription ${live.id} cancelled at period end by its user`);
    sendSubscriptionEmail(user.id, {
      kind: 'cancel_scheduled',
      planName: live.price.plan.name,
      periodEnd: live.currentPeriodEnd,
      byInvoice: true,
    });
    return billingSummary(user);
  }
  const provider = billingProvider();
  const state = await provider.cancelSubscription(
    live.providerSubscriptionId!,
    true,
  );
  const now = new Date();
  await cipseqPrisma.$transaction(async (tx) => {
    await tx.subscription.update({
      where: { id: live.id },
      data: { cancelAtPeriodEnd: true, cancelledAt: now },
    });
    await auditEvent(
      user.id,
      'subscription.cancel_requested',
      null,
      {
        subscriptionId: live.id,
        planCode: live.price.plan.code,
        source: 'user',
      },
      tx,
    );
  });
  await applySubscriptionState(state, now, 'user');
  clearPaidPlanCache(user.id);
  logger.log(`Subscription ${live.id} cancelled at period end by its user`);
  sendSubscriptionEmail(user.id, {
    kind: 'cancel_scheduled',
    planName: live.price.plan.name,
    periodEnd: state.currentPeriodEnd ?? live.currentPeriodEnd,
  });
  return billingSummary(user);
}

// Paid ones, and for a company plan also the issued ones still to pay (with
// their order for Checkout), and cancelled or expired ones.
export async function listInvoices(userId: string): Promise<InvoiceResponse[]> {
  const rows = await cipseqPrisma.billingInvoice.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: INVOICE_LIST_MAX,
    select: INVOICE_VIEW_FIELDS,
  });
  return rows.map(toInvoiceView);
}

const lockSubscription = (
  tx: Pick<typeof cipseqPrisma, '$executeRaw'>,
  providerSubscriptionId: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:subscription:${providerSubscriptionId}`}::text, 0))`;

export type StateSource = 'webhook' | 'checkout' | 'user' | 'reconcile';

interface StateResult {
  change: StateChange | null;
  alert: AlertInput | null;
}

// Stores the provider's state unless a newer one is already stored. Returns
// the change of status, if there was one, for the email after the commit, and
// an alert when a checkout ended after the provider had charged it (paid in
// one tab while another replaced it): money the gateway never served.
async function applyState(
  tx: Client,
  state: ProviderSubscriptionState,
  at: Date,
  source: StateSource,
): Promise<StateResult> {
  await lockSubscription(tx, state.providerSubscriptionId);
  const row = await tx.subscription.findUnique({
    where: { providerSubscriptionId: state.providerSubscriptionId },
    select: {
      id: true,
      userId: true,
      status: true,
      providerStateAt: true,
      price: {
        select: {
          amountMinor: true,
          currency: true,
          plan: { select: { code: true, name: true } },
        },
      },
    },
  });
  if (!row) {
    logger.warn(`State for an unknown subscription ignored (${source})`);
    return { change: null, alert: null };
  }
  if (row.providerStateAt && at.getTime() < row.providerStateAt.getTime()) {
    return { change: null, alert: null };
  }
  const alert =
    row.status === 'CREATED' &&
    ENDED.includes(state.status) &&
    state.paidCount > 0
      ? await raiseAlert(tx, {
          kind: 'UNSERVED_PAYMENT',
          detail: 'charged_then_cancelled',
          // The charge's payment id comes with its invoice; one alert per
          // subscription either way.
          subjectId: state.providerSubscriptionId,
          userId: row.userId,
          subscriptionId: row.id,
          amountMinor: row.price.amountMinor,
          currency: row.price.currency,
        })
      : null;
  await tx.subscription.update({
    where: { id: row.id },
    data: {
      status: state.status,
      currentPeriodStart: state.currentPeriodStart,
      currentPeriodEnd: state.currentPeriodEnd,
      endedAt: state.endedAt,
      providerStateAt: at,
    },
  });
  if (row.status === state.status) {
    return { change: null, alert };
  }
  await auditEvent(
    row.userId,
    'subscription.status_changed',
    null,
    {
      subscriptionId: row.id,
      planCode: row.price.plan.code,
      from: row.status,
      to: state.status,
      source,
    },
    tx,
  );
  if (source === 'reconcile') {
    logger.log(
      `Reconciled subscription ${row.id}: ${row.status} -> ${state.status}`,
    );
  }
  return {
    change: {
      userId: row.userId,
      planName: row.price.plan.name,
      from: row.status,
      to: state.status,
      currentPeriodEnd: state.currentPeriodEnd,
      byInvoice: false,
    },
    alert,
  };
}

// Returns whether the status changed.
export async function applySubscriptionState(
  state: ProviderSubscriptionState,
  at: Date,
  source: StateSource,
): Promise<boolean> {
  const result = await cipseqPrisma.$transaction((tx) =>
    applyState(tx, state, at, source),
  );
  afterChange(result.change);
  notifyAlert(result.alert);
  return result.change !== null;
}

// Also used by the reconciliation job, for charges whose webhook was lost.
export async function upsertInvoice(
  tx: Client,
  invoice: ProviderInvoice,
): Promise<void> {
  if (!invoice.providerSubscriptionId) {
    return;
  }
  const subscription = await tx.subscription.findUnique({
    where: { providerSubscriptionId: invoice.providerSubscriptionId },
    select: {
      id: true,
      userId: true,
      currentPeriodStart: true,
      currentPeriodEnd: true,
    },
  });
  if (!subscription) {
    logger.warn('Invoice for an unknown subscription ignored');
    return;
  }
  const period = invoicePeriod(invoice, subscription);
  const data = {
    providerPaymentId: invoice.providerPaymentId,
    amountMinor: invoice.amountMinor,
    taxMinor: invoice.taxMinor,
    currency: invoice.currency,
    status: invoice.status,
    invoiceUrl: invoice.invoiceUrl,
    paidAt: invoice.paidAt,
  };
  await tx.billingInvoice.upsert({
    where: { providerInvoiceId: invoice.providerInvoiceId },
    create: {
      ...data,
      ...period,
      providerInvoiceId: invoice.providerInvoiceId,
      subscriptionId: subscription.id,
      userId: subscription.userId,
    },
    // A period already set (by subscription.charged) is never replaced with
    // the nulls Razorpay sends.
    update: period.periodStart ? { ...data, ...period } : data,
  });
}

const PERIOD_MATCH_MS = 24 * 60 * 60 * 1000;

// Razorpay leaves billing_start and billing_end out of subscription invoices.
// The subscription's current period is this invoice's only when the payment
// landed within a day of that period's start: a renewal invoice that arrives
// before its subscription.charged would otherwise get the month before. Left
// null then; subscription.charged fills it in (applyChargedPeriod).
function invoicePeriod(
  invoice: ProviderInvoice,
  subscription: {
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
  },
): { periodStart: Date | null; periodEnd: Date | null } {
  if (invoice.periodStart) {
    return { periodStart: invoice.periodStart, periodEnd: invoice.periodEnd };
  }
  const { currentPeriodStart: start, currentPeriodEnd: end } = subscription;
  if (
    invoice.paidAt &&
    start &&
    end &&
    Math.abs(invoice.paidAt.getTime() - start.getTime()) <= PERIOD_MATCH_MS
  ) {
    return { periodStart: start, periodEnd: end };
  }
  return { periodStart: null, periodEnd: null };
}

// subscription.charged: the period in the event is the one its payment paid
// for. The invoice may not be stored yet (invoice.paid can come second); then
// invoicePeriod() finds the same period on the subscription row.
async function applyChargedPeriod(
  tx: Client,
  providerInvoiceId: string,
  state: ProviderSubscriptionState,
): Promise<void> {
  if (!state.currentPeriodStart || !state.currentPeriodEnd) {
    return;
  }
  await tx.billingInvoice.updateMany({
    where: { providerInvoiceId },
    data: {
      periodStart: state.currentPeriodStart,
      periodEnd: state.currentPeriodEnd,
    },
  });
}

class DuplicateEvent extends Error {}

// A signed webhook. The event id is stored in the same transaction as what it
// changes, so a failure leaves nothing behind and the provider's retry runs it
// again, while a resent event that already ran changes nothing.
export async function handleWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ received: true }> {
  const provider = billingProvider();
  const event: ProviderEvent | null = provider.parseWebhook(rawBody, headers);
  if (!event) {
    return { received: true };
  }
  const none = {
    state: { change: null, alert: null } as StateResult,
    invoiceOutcome: null as Awaited<ReturnType<typeof applyInvoiceState>>,
    notifyRefund: null as string | null,
    alert: null as AlertInput | null,
  };
  let result: typeof none;
  try {
    result = await cipseqPrisma.$transaction(async (tx) => {
      // A failed payment names its invoice or order, which says whose it was.
      const failedFor = event.payment
        ? await invoiceForPayment(tx, event.payment)
        : null;
      try {
        await tx.paymentEvent.create({
          data: {
            provider: provider.provider,
            eventId: event.eventId,
            type: event.type,
            userId: failedFor?.userId ?? null,
            subscriptionId:
              event.subscription?.providerSubscriptionId ??
              event.invoice?.providerSubscriptionId ??
              null,
            providerPaymentId:
              event.payment?.providerPaymentId ??
              event.refund?.providerPaymentId ??
              event.dispute?.providerPaymentId ??
              event.invoice?.providerPaymentId ??
              null,
          },
        });
      } catch (error) {
        throw isUniqueViolation(error) ? new DuplicateEvent() : error;
      }
      if (event.refund) {
        const refund = await applyRefundEvent(tx, event.refund);
        return { ...none, notifyRefund: refund.notify, alert: refund.alert };
      }
      if (event.dispute) {
        const { alert } = await applyDisputeEvent(
          tx,
          event.dispute,
          event.createdAt,
        );
        return { ...none, alert };
      }
      if (event.payment) {
        // payment.failed: only recorded above. The bank reverses any debit.
        return none;
      }
      if (event.invoice && !event.invoice.providerSubscriptionId) {
        // An invoice the gateway issued (a company plan).
        return {
          ...none,
          invoiceOutcome: await applyInvoiceState(tx, event.invoice, 'webhook'),
        };
      }
      if (event.invoice) {
        await upsertInvoice(tx, event.invoice);
      }
      if (event.subscription && event.chargedInvoiceId) {
        await applyChargedPeriod(
          tx,
          event.chargedInvoiceId,
          event.subscription,
        );
      }
      return {
        ...none,
        state: event.subscription
          ? await applyState(tx, event.subscription, event.createdAt, 'webhook')
          : none.state,
      };
    });
  } catch (error) {
    if (error instanceof DuplicateEvent) {
      return { received: true };
    }
    throw error;
  }
  afterChange(result.state.change);
  notifyAlert(result.state.alert);
  afterInvoiceOutcome(result.invoiceOutcome);
  notifyRefund(result.notifyRefund);
  notifyAlert(result.alert);
  return { received: true };
}
