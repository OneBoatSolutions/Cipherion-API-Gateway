import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  subscriptionEmail,
  type SubscriptionEmailKind,
} from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import { effectivePlan, isMaster } from '../cipseq/plan-limits.js';
import { loadAccountType } from '../dashboard/account-type.js';
import { loadPhoneNumber } from '../dashboard/contact.js';
import type { SubscriptionStatus } from '../generated/cipseq/enums.js';
import { Prisma } from '../generated/cipseq/client.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import type {
  BillingDetailsDto,
  BillingSummaryResponse,
  CheckoutResponse,
  InvoiceResponse,
  SubscriptionResponse,
} from './billing.dto.js';
import type {
  CheckoutProof,
  ProviderEvent,
  ProviderInvoice,
  ProviderSubscriptionState,
} from './billing-provider.js';
import { clearPaidPlanCache } from './paid-plan.js';
import { billingProvider, razorpayConfig } from './razorpay.js';

// A user's subscription. Its state changes only from the provider's own word:
// a signed webhook, or a fetch from the provider's API after checkout. What
// the browser says is never trusted. The KMS rule applies here too: the
// provider is called first, outside any transaction, then the row commits
// with its audit row.

const logger = new Logger('Billing');

export const ACCOUNT_TYPE_REQUIRED = 'ACCOUNT_TYPE_REQUIRED';
export const PHONE_REQUIRED = 'PHONE_REQUIRED';
export const BILLING_DETAILS_REQUIRED = 'BILLING_DETAILS_REQUIRED';
export const SUBSCRIPTION_EXISTS = 'SUBSCRIPTION_EXISTS';

// Covered by the partial unique index: one per user.
const LIVE: SubscriptionStatus[] = [
  'CREATED',
  'AUTHENTICATED',
  'ACTIVE',
  'PENDING',
];
const ENDED: SubscriptionStatus[] = ['CANCELLED', 'COMPLETED', 'EXPIRED'];
const INVOICE_LIST_MAX = 100;

export interface BillingUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
}

type Client = Pick<
  typeof cipseqPrisma,
  | '$executeRaw'
  | 'subscription'
  | 'billingInvoice'
  | 'paymentEvent'
  | 'auditEvent'
>;

const conflict = (code: string, message: string) =>
  new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code,
    message,
  });

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

const SUBSCRIPTION_FIELDS = {
  id: true,
  userId: true,
  status: true,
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
  return {
    available: razorpayConfig() !== null,
    plan: {
      code: plan?.code ?? 'master',
      name: plan?.name ?? 'Master',
      status: plan?.paid?.status ?? null,
      currentPeriodEnd: plan?.paid?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: plan?.paid?.cancelAtPeriodEnd ?? false,
    },
    subscription: subscription ? toSubscription(subscription) : null,
    details,
  };
}

// The payment provider asks for a phone number on every payment, so paying for a
// plan needs one on the profile (PATCH /dashboard/profile). The free plan doesn't.
async function requirePhoneNumber(userId: string): Promise<string> {
  const phoneNumber = await loadPhoneNumber(userId);
  if (!phoneNumber) {
    throw conflict(
      PHONE_REQUIRED,
      'Add a phone number to your profile before paying for a plan',
    );
  }
  return phoneNumber;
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
): Promise<CheckoutResponse> {
  const provider = billingProvider();
  if (isMaster(user)) {
    throw conflict(
      'MASTER_ACCOUNT',
      'Master accounts have no limits and need no subscription',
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
  const price = await cipseqPrisma.billingPrice.findFirst({
    where: { id: priceId, active: true, plan: { active: true } },
    select: {
      id: true,
      period: true,
      currency: true,
      amountMinor: true,
      providerPlanId: true,
      plan: { select: { code: true, name: true } },
    },
  });
  if (!price) {
    throw new NotFoundException('No such price on offer');
  }
  const checkout = (row: { id: string; providerSubscriptionId: string }) => ({
    subscriptionId: row.id,
    provider: provider.provider,
    providerSubscriptionId: row.providerSubscriptionId,
    keyId: provider.publicKey,
    planName: price.plan.name,
    period: price.period,
    amountMinor: Number(price.amountMinor),
    currency: price.currency,
    prefill: { name: user.name, email: user.email, contact },
  });

  const live = await cipseqPrisma.subscription.findFirst({
    where: { userId: user.id, status: { in: LIVE } },
    select: {
      id: true,
      status: true,
      priceId: true,
      providerSubscriptionId: true,
      currentPeriodEnd: true,
    },
  });
  if (live) {
    // Checkout opened and closed again: the same one is reused, or replaced
    // when another price is chosen.
    if (live.status !== 'CREATED') {
      throw conflict(
        SUBSCRIPTION_EXISTS,
        'You already have a subscription. Cancel it, and subscribe again after it ends',
      );
    }
    if (live.priceId === price.id) {
      return checkout(live);
    }
    const state = await provider.cancelSubscription(
      live.providerSubscriptionId,
      false,
    );
    await applySubscriptionState(state, new Date(), 'user');
  }

  const state = await provider.createSubscription({
    providerPlanId: price.providerPlanId,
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
    return checkout(row);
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
  const provider = billingProvider();
  const state = await provider.cancelSubscription(
    live.providerSubscriptionId,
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

export async function listInvoices(userId: string): Promise<InvoiceResponse[]> {
  const rows = await cipseqPrisma.billingInvoice.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: INVOICE_LIST_MAX,
    select: {
      id: true,
      subscriptionId: true,
      amountMinor: true,
      taxMinor: true,
      currency: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      invoiceUrl: true,
      paidAt: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    amountMinor: Number(row.amountMinor),
    taxMinor: row.taxMinor === null ? null : Number(row.taxMinor),
  }));
}

const lockSubscription = (
  tx: Pick<typeof cipseqPrisma, '$executeRaw'>,
  providerSubscriptionId: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:subscription:${providerSubscriptionId}`}::text, 0))`;

interface StateChange {
  userId: string;
  planName: string;
  from: SubscriptionStatus;
  to: SubscriptionStatus;
  currentPeriodEnd: Date | null;
}

// Stores the provider's state unless a newer one is already stored. Returns
// the change of status, if there was one, for the email after the commit.
async function applyState(
  tx: Client,
  state: ProviderSubscriptionState,
  at: Date,
  source: 'webhook' | 'checkout' | 'user',
): Promise<StateChange | null> {
  await lockSubscription(tx, state.providerSubscriptionId);
  const row = await tx.subscription.findUnique({
    where: { providerSubscriptionId: state.providerSubscriptionId },
    select: {
      id: true,
      userId: true,
      status: true,
      providerStateAt: true,
      price: { select: { plan: { select: { code: true, name: true } } } },
    },
  });
  if (!row) {
    logger.warn(`State for an unknown subscription ignored (${source})`);
    return null;
  }
  if (row.providerStateAt && at.getTime() < row.providerStateAt.getTime()) {
    return null;
  }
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
    return null;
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
  return {
    userId: row.userId,
    planName: row.price.plan.name,
    from: row.status,
    to: state.status,
    currentPeriodEnd: state.currentPeriodEnd,
  };
}

export async function applySubscriptionState(
  state: ProviderSubscriptionState,
  at: Date,
  source: 'webhook' | 'checkout' | 'user',
): Promise<void> {
  const change = await cipseqPrisma.$transaction((tx) =>
    applyState(tx, state, at, source),
  );
  afterChange(change);
}

function afterChange(change: StateChange | null): void {
  if (!change) {
    return;
  }
  clearPaidPlanCache(change.userId);
  logger.log(
    `Subscription of user ${change.userId}: ${change.from} -> ${change.to}`,
  );
  const kind = emailFor(change.from, change.to);
  if (kind) {
    sendSubscriptionEmail(change.userId, {
      kind,
      planName: change.planName,
      periodEnd: change.currentPeriodEnd,
    });
  }
}

function emailFor(
  from: SubscriptionStatus,
  to: SubscriptionStatus,
): SubscriptionEmailKind | null {
  if (to === 'ACTIVE') {
    return 'activated';
  }
  if (to === 'PENDING') {
    return 'payment_pending';
  }
  if (to === 'HALTED') {
    return 'halted';
  }
  // A checkout abandoned and replaced ends too, but was never paid.
  if (ENDED.includes(to) && from !== 'CREATED') {
    return 'ended';
  }
  return null;
}

async function upsertInvoice(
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
  let change: StateChange | null = null;
  try {
    change = await cipseqPrisma.$transaction(async (tx) => {
      try {
        await tx.paymentEvent.create({
          data: {
            provider: provider.provider,
            eventId: event.eventId,
            type: event.type,
            subscriptionId:
              event.subscription?.providerSubscriptionId ??
              event.invoice?.providerSubscriptionId ??
              null,
          },
        });
      } catch (error) {
        throw isUniqueViolation(error) ? new DuplicateEvent() : error;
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
      return event.subscription
        ? applyState(tx, event.subscription, event.createdAt, 'webhook')
        : null;
    });
  } catch (error) {
    if (error instanceof DuplicateEvent) {
      return { received: true };
    }
    throw error;
  }
  afterChange(change);
  return { received: true };
}

// Not awaited, like every email. The address is looked up here and never
// logged.
function sendSubscriptionEmail(
  userId: string,
  details: {
    kind: SubscriptionEmailKind;
    planName: string;
    periodEnd: Date | null;
  },
): void {
  void (async () => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
    if (user) {
      mailer.send(subscriptionEmail(user, details), userId);
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email user ${userId} about their subscription: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}
