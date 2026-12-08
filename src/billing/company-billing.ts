import { randomUUID } from 'node:crypto';
import { Logger, NotFoundException } from '@nestjs/common';
import { overdueInvoiceEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import type {
  BillingInvoiceKind,
  BillingPeriod,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { findMasterAccounts } from '../master/admin-keys.js';
import {
  afterChange,
  type Client,
  conflict,
  customerName,
  formatInr,
  isUniqueViolation,
  LIVE,
  type StateChange,
  SUBSCRIPTION_EXISTS,
} from './billing-common.js';
import { type AlertInput, notifyAlert, raiseAlert } from './alerts.js';
import type { InvoiceLine, ProviderInvoice } from './billing-provider.js';
import { clearPaidPlanCache, RENEWAL_GRACE_DAYS } from './paid-plan.js';
import { billingProvider, razorpayConfig } from './razorpay.js';
import { addPeriod, countSeatsUsed, proratedAmount } from './seats.js';

// Company plans: seats paid for by an invoice each period, because Razorpay
// can't change the quantity of an Indian subscription once its mandate is set
// up. The gateway issues the invoices; only Razorpay's word that one is paid
// (the invoice.paid webhook, or a fetch after Checkout) starts or extends the
// subscription or adds seats. The provider is called first, outside any
// transaction, then the rows commit with their audit rows.

const logger = new Logger('CompanyBilling');

export const SEATS_IN_USE = 'SEATS_IN_USE';
export const SEAT_CHANGE_UNSUPPORTED = 'SEAT_CHANGE_UNSUPPORTED';
export const MAX_SEATS = 100_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// How long the first invoice can be paid.
const FIRST_INVOICE_DAYS = 7;
// An invoice with payment terms stays payable this long after its due date,
// while the master accounts are told it's overdue.
const OVERDUE_PAYABLE_DAYS = 30;
// Razorpay's smallest amount: ₹1.
const MIN_INVOICE_MINOR = 100n;
// An invoice paid after the gateway had cancelled it or let it expire.
export const PAID_LATE = 'paid_late';
const RUN_EVERY_MS = HOUR_MS;

const PERIOD_WORD: Record<BillingPeriod, string> = {
  MONTHLY: 'month',
  YEARLY: 'year',
};

// RENEWAL_NOTICE_DAYS, read on each run.
export function renewalNoticeDays(): number {
  const value = process.env.RENEWAL_NOTICE_DAYS;
  return value === undefined || value === '' ? 7 : Number(value);
}

const plusDays = (date: Date, days: number) =>
  new Date(date.getTime() + days * DAY_MS);

// When Razorpay stops accepting payment of an invoice due at `dueAt`.
const payableUntil = (dueAt: Date, terms: number) =>
  terms > 0 ? plusDays(dueAt, OVERDUE_PAYABLE_DAYS) : dueAt;

const lockSubscription = (
  tx: Pick<typeof cipseqPrisma, '$executeRaw'>,
  subscriptionId: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:invoice-subscription:${subscriptionId}`}::text, 0))`;

// An invoice as the dashboard shows it, with what Checkout needs to pay it.
export interface InvoiceView {
  id: string;
  subscriptionId: string;
  kind: BillingInvoiceKind;
  amountMinor: number;
  taxMinor: number | null;
  currency: string;
  status: string;
  seats: number | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  dueAt: Date | null;
  invoiceUrl: string | null;
  providerOrderId: string | null;
  paidAt: Date | null;
  // Refunded so far, or on its way back (refunds that haven't failed).
  refundedMinor: number;
}

export const INVOICE_VIEW_FIELDS = {
  id: true,
  subscriptionId: true,
  kind: true,
  amountMinor: true,
  taxMinor: true,
  currency: true,
  status: true,
  seats: true,
  periodStart: true,
  periodEnd: true,
  dueAt: true,
  invoiceUrl: true,
  providerOrderId: true,
  paidAt: true,
  refunds: {
    where: { status: { not: 'failed' } },
    select: { amountMinor: true },
  },
} as const;

export const toInvoiceView = ({
  refunds = [],
  ...row
}: {
  refunds?: { amountMinor: bigint }[];
  id: string;
  subscriptionId: string;
  kind: BillingInvoiceKind;
  amountMinor: bigint;
  taxMinor: bigint | null;
  currency: string;
  status: string;
  seats: number | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  dueAt: Date | null;
  invoiceUrl: string | null;
  providerOrderId: string | null;
  paidAt: Date | null;
}): InvoiceView => ({
  ...row,
  amountMinor: Number(row.amountMinor),
  taxMinor: row.taxMinor === null ? null : Number(row.taxMinor),
  refundedMinor: Number(
    refunds.reduce((sum, { amountMinor }) => sum + amountMinor, 0n),
  ),
});

interface PriceForInvoice {
  id: string;
  period: BillingPeriod;
  currency: string;
  amountMinor: bigint;
  plan: { code: string; name: string };
}

function periodLine(price: PriceForInvoice, seats: number): InvoiceLine {
  return {
    name: `${price.plan.name}: ${seats} ${seats === 1 ? 'seat' : 'seats'}`,
    description: `One ${PERIOD_WORD[price.period]}, ${formatInr(price.amountMinor)} per seat`,
    unitAmountMinor: price.amountMinor,
    quantity: seats,
  };
}

async function assertSeatsCover(userId: string, seats: number): Promise<void> {
  const used = await countSeatsUsed(cipseqPrisma, userId);
  if (seats < used) {
    throw conflict(
      SEATS_IN_USE,
      `${used} people hold a seat in your projects' groups. Choose at least ${used} seats, or remove people first`,
      { seatsUsed: used },
    );
  }
}

export interface InvoiceSubscribeInput {
  userId: string;
  providerCustomerId: string;
  price: PriceForInvoice;
  seats: number;
  // 0: paid in advance. N: active at once, the invoice due N days later.
  paymentTermsDays: number;
  // Audited as: the user, or the master account behind an admin API key.
  actorUserId: string;
  auditExtra?: Record<string, unknown>;
}

// The first invoice of a company plan. Paid in advance, the subscription
// starts when it's paid, for one period from the payment. With payment terms,
// it starts now and the invoice is due later.
export async function subscribeByInvoice(
  input: InvoiceSubscribeInput,
  now = new Date(),
): Promise<{ subscriptionId: string; invoice: InvoiceView }> {
  const { userId, price, seats, paymentTermsDays: terms } = input;
  await assertSeatsCover(userId, seats);
  const provider = billingProvider();
  const subscriptionId = randomUUID();
  const startsNow = terms > 0;
  const periodStart = startsNow ? now : null;
  const periodEnd = startsNow ? addPeriod(now, price.period) : null;
  const dueAt = plusDays(now, startsNow ? terms : FIRST_INVOICE_DAYS);
  const issued = await provider.createInvoice({
    providerCustomerId: input.providerCustomerId,
    line: periodLine(price, seats),
    currency: price.currency,
    expireBy: payableUntil(dueAt, terms),
    notes: { userId, subscriptionId, kind: 'PERIOD' },
  });
  let invoiceId: string;
  try {
    invoiceId = await cipseqPrisma.$transaction(async (tx) => {
      await tx.subscription.create({
        data: {
          id: subscriptionId,
          userId,
          priceId: price.id,
          provider: provider.provider,
          collection: 'INVOICE',
          status: startsNow ? 'ACTIVE' : 'CREATED',
          seats,
          paymentTermsDays: terms,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
        },
      });
      const row = await tx.billingInvoice.create({
        data: {
          subscriptionId,
          userId,
          kind: 'PERIOD',
          providerInvoiceId: issued.providerInvoiceId,
          providerOrderId: issued.providerOrderId,
          amountMinor: issued.amountMinor,
          taxMinor: issued.taxMinor,
          currency: issued.currency,
          status: 'issued',
          seats,
          periodStart,
          periodEnd,
          dueAt,
          invoiceUrl: issued.invoiceUrl,
        },
        select: { id: true },
      });
      await auditEvent(
        input.actorUserId,
        'subscription.created',
        null,
        {
          subscriptionId,
          planCode: price.plan.code,
          priceId: price.id,
          collection: 'INVOICE',
          seats,
          paymentTermsDays: terms,
          ...input.auditExtra,
        },
        tx,
      );
      await auditEvent(
        input.actorUserId,
        'billing.invoice_issued',
        null,
        {
          subscriptionId,
          invoiceId: row.id,
          kind: 'PERIOD',
          seats,
          amountMinor: String(issued.amountMinor),
        },
        tx,
      );
      return row.id;
    });
  } catch (error) {
    // Another request started one at the same moment; this invoice is never
    // used.
    await provider
      .cancelInvoice(issued.providerInvoiceId)
      .catch(() => undefined);
    if (isUniqueViolation(error)) {
      throw conflict(
        SUBSCRIPTION_EXISTS,
        'A subscription was started at the same time. Reload and try again',
      );
    }
    throw error;
  }
  logger.log(`Subscription ${subscriptionId} created for user ${userId}`);
  if (startsNow) {
    afterChange({
      userId,
      planName: price.plan.name,
      from: 'CREATED',
      to: 'ACTIVE',
      currentPeriodEnd: periodEnd,
      byInvoice: true,
    });
  }
  const row = await cipseqPrisma.billingInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: INVOICE_VIEW_FIELDS,
  });
  return { subscriptionId, invoice: toInvoiceView(row) };
}

// The unpaid first invoice, for Checkout opened and closed again.
export async function firstInvoiceOf(
  subscriptionId: string,
): Promise<InvoiceView | null> {
  const row = await cipseqPrisma.billingInvoice.findFirst({
    where: { subscriptionId, kind: 'PERIOD', status: 'issued' },
    orderBy: { createdAt: 'desc' },
    select: INVOICE_VIEW_FIELDS,
  });
  return row ? toInvoiceView(row) : null;
}

export type InvoiceSource =
  'webhook' | 'checkout' | 'reconcile' | 'renewal' | 'user' | 'admin';

// The provider's word on an invoice before the gateway gives up on it. Paid,
// expired, or cancelled by someone else: applied, and its status returned.
// Still open and `cancel` set: cancelled at the provider, and 'cancelled'
// returned for the caller to record. A cancel refused because it was paid that
// moment is fetched again and applied. Throws while the provider can't
// answer, so nothing is ended on a guess.
export async function settleInvoice(
  providerInvoiceId: string,
  { cancel, source }: { cancel: boolean; source: InvoiceSource },
): Promise<string> {
  const provider = billingProvider();
  let invoice = await provider.fetchInvoice(providerInvoiceId);
  if (invoice.status === 'issued' && cancel) {
    try {
      await provider.cancelInvoice(providerInvoiceId);
      return 'cancelled';
    } catch (error) {
      invoice = await provider.fetchInvoice(providerInvoiceId);
      if (invoice.status === 'issued') {
        throw error;
      }
    }
  }
  if (invoice.status !== 'issued') {
    const outcome = await cipseqPrisma.$transaction((tx) =>
      applyInvoiceState(tx, invoice, source),
    );
    afterInvoiceOutcome(outcome);
  }
  return invoice.status;
}

// A subscription whose first invoice was never paid, replaced by another
// choice or abandoned: its invoices are settled with the provider, then it
// ends. 'paid' when Razorpay says one was paid after all: the plan has just
// been started instead, and nothing ends.
export async function endUnpaidSubscription(
  subscriptionId: string,
  actorUserId: string,
  now = new Date(),
  source: InvoiceSource = 'user',
): Promise<'ended' | 'paid'> {
  const open = await cipseqPrisma.billingInvoice.findMany({
    where: { subscriptionId, status: 'issued' },
    select: { id: true, providerInvoiceId: true },
  });
  const cancelled: string[] = [];
  let paid = false;
  for (const invoice of open) {
    const status = await settleInvoice(invoice.providerInvoiceId, {
      cancel: true,
      source,
    });
    if (status === 'cancelled') {
      cancelled.push(invoice.id);
    } else if (status === 'paid') {
      paid = true;
    }
  }
  await cipseqPrisma.$transaction(async (tx) => {
    await lockSubscription(tx, subscriptionId);
    await tx.billingInvoice.updateMany({
      where: { id: { in: cancelled }, status: 'issued' },
      data: { status: 'cancelled' },
    });
    if (paid) {
      return;
    }
    const { count } = await tx.subscription.updateMany({
      where: { id: subscriptionId, status: 'CREATED' },
      data: { status: 'EXPIRED', endedAt: now },
    });
    if (count > 0) {
      await auditEvent(
        actorUserId,
        'subscription.status_changed',
        null,
        { subscriptionId, from: 'CREATED', to: 'EXPIRED', source },
        tx,
      );
    }
  });
  if (paid) {
    logger.log(
      `Subscription ${subscriptionId} was paid before it could be ended`,
    );
  }
  return paid ? 'paid' : 'ended';
}

export interface InvoiceOutcome {
  userId: string;
  change: StateChange | null;
  // Seats went up: a renewal invoice issued for fewer is cancelled and issued
  // again.
  refreshRenewalOf: string | null;
  // A payment the gateway couldn't serve, for the master accounts.
  alert: AlertInput | null;
}

const SUBSCRIPTION_FOR_INVOICE = {
  id: true,
  userId: true,
  status: true,
  seats: true,
  currentPeriodEnd: true,
  price: {
    select: { period: true, plan: { select: { code: true, name: true } } },
  },
} as const;

// An invoice the gateway issued, as the provider reports it (a webhook, or a
// fetch after Checkout). Returns null for any other invoice. Runs inside the
// caller's transaction; afterInvoiceOutcome() runs after the commit.
export async function applyInvoiceState(
  tx: Client,
  invoice: ProviderInvoice,
  source: InvoiceSource,
  now = new Date(),
): Promise<InvoiceOutcome | null> {
  const found = await tx.billingInvoice.findUnique({
    where: { providerInvoiceId: invoice.providerInvoiceId },
    select: { subscriptionId: true, kind: true },
  });
  if (!found || found.kind === 'SUBSCRIPTION_CHARGE') {
    return null;
  }
  await lockSubscription(tx, found.subscriptionId);
  const row = await tx.billingInvoice.findUniqueOrThrow({
    where: { providerInvoiceId: invoice.providerInvoiceId },
    select: {
      id: true,
      kind: true,
      status: true,
      seats: true,
      periodStart: true,
      periodEnd: true,
    },
  });
  const sub = await tx.subscription.findUniqueOrThrow({
    where: { id: found.subscriptionId },
    select: SUBSCRIPTION_FOR_INVOICE,
  });
  // Only PERIOD and SEATS invoices reach here (checked above).
  const kind = row.kind as 'PERIOD' | 'SEATS';
  const outcome: InvoiceOutcome = {
    userId: sub.userId,
    change: null,
    refreshRenewalOf: null,
    alert: null,
  };
  const change = (to: SubscriptionStatus, periodEnd: Date | null) =>
    sub.status === to
      ? null
      : {
          userId: sub.userId,
          planName: sub.price.plan.name,
          from: sub.status,
          to,
          currentPeriodEnd: periodEnd,
          byInvoice: true,
        };
  const auditStatus = async (to: SubscriptionStatus) => {
    if (sub.status !== to) {
      await auditEvent(
        sub.userId,
        'subscription.status_changed',
        null,
        {
          subscriptionId: sub.id,
          planCode: sub.price.plan.code,
          from: sub.status,
          to,
          source,
        },
        tx,
      );
    }
  };

  if (invoice.status === 'paid') {
    if (row.status === 'paid' || row.status === PAID_LATE) {
      return null;
    }
    // Paid although the gateway had already given up on it (a cancel that
    // raced the payment). Not 'paid': another invoice may hold its period.
    const abandoned = row.status !== 'issued';
    await tx.billingInvoice.update({
      where: { id: row.id },
      data: {
        status: abandoned ? PAID_LATE : 'paid',
        paidAt: invoice.paidAt ?? now,
        providerPaymentId: invoice.providerPaymentId,
        amountMinor: invoice.amountMinor,
        taxMinor: invoice.taxMinor,
        invoiceUrl: invoice.invoiceUrl ?? undefined,
      },
    });
    await auditEvent(
      sub.userId,
      'billing.invoice_paid',
      null,
      {
        subscriptionId: sub.id,
        invoiceId: row.id,
        kind,
        seats: row.seats,
        amountMinor: String(invoice.amountMinor),
        source,
        ...(abandoned ? { late: true } : {}),
      },
      tx,
    );
    if (abandoned || !LIVE.includes(sub.status)) {
      // Nothing is switched back on by itself: a master account refunds it,
      // or sets the company up again, by hand.
      outcome.alert = await raiseAlert(tx, {
        kind: 'UNSERVED_PAYMENT',
        detail: abandoned ? 'paid_after_cancel' : 'paid_after_end',
        subjectId: invoice.providerPaymentId ?? invoice.providerInvoiceId,
        userId: sub.userId,
        subscriptionId: sub.id,
        invoiceId: row.id,
        providerPaymentId: invoice.providerPaymentId,
        amountMinor: invoice.amountMinor,
        currency: invoice.currency,
      });
      return outcome;
    }
    if (row.kind === 'PERIOD') {
      if (sub.status === 'CREATED') {
        const start = invoice.paidAt ?? now;
        const end = addPeriod(start, sub.price.period);
        await tx.billingInvoice.update({
          where: { id: row.id },
          data: { periodStart: start, periodEnd: end },
        });
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: 'ACTIVE',
            currentPeriodStart: start,
            currentPeriodEnd: end,
            seats: row.seats ?? sub.seats,
            nextSeats: null,
          },
        });
        await auditStatus('ACTIVE');
        outcome.change = change('ACTIVE', end);
      } else if (
        row.periodStart &&
        row.periodEnd &&
        row.periodStart <= now &&
        (!sub.currentPeriodEnd || row.periodEnd > sub.currentPeriodEnd)
      ) {
        // The next period, paid during the grace days. Paid before it starts,
        // the renewal job moves to it when the current one ends, so seats
        // lowered for the next period stay until then.
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: 'ACTIVE',
            currentPeriodStart: row.periodStart,
            currentPeriodEnd: row.periodEnd,
            seats: row.seats ?? sub.seats,
            nextSeats: null,
          },
        });
        await auditStatus('ACTIVE');
        outcome.change = change('ACTIVE', row.periodEnd);
      }
      // Otherwise paid ahead, or a period with payment terms already
      // running: only marked paid.
    } else if (row.seats !== null && row.seats > sub.seats) {
      await tx.subscription.update({
        where: { id: sub.id },
        data: { seats: row.seats },
      });
      outcome.refreshRenewalOf = sub.id;
    }
    return outcome;
  }

  if (invoice.status === 'expired' || invoice.status === 'cancelled') {
    if (row.status !== 'issued') {
      return null;
    }
    await tx.billingInvoice.update({
      where: { id: row.id },
      data: { status: invoice.status },
    });
    await auditEvent(
      sub.userId,
      invoice.status === 'expired'
        ? 'billing.invoice_expired'
        : 'billing.invoice_cancelled',
      null,
      { subscriptionId: sub.id, invoiceId: row.id, kind, source },
      tx,
    );
    if (row.kind === 'PERIOD' && sub.status === 'CREATED') {
      await tx.subscription.update({
        where: { id: sub.id },
        data: { status: 'EXPIRED', endedAt: now },
      });
      await auditStatus('EXPIRED');
      outcome.change = change('EXPIRED', null);
    }
    return outcome;
  }
  return null;
}

export function afterInvoiceOutcome(outcome: InvoiceOutcome | null): void {
  if (!outcome) {
    return;
  }
  clearPaidPlanCache(outcome.userId);
  afterChange(outcome.change);
  notifyAlert(outcome.alert);
  if (outcome.refreshRenewalOf) {
    void cancelStaleRenewal(outcome.refreshRenewalOf);
  }
}

// A renewal invoice issued before the seats changed is for the wrong count:
// it's cancelled, and the renewal job issues it again with the right one.
export async function cancelStaleRenewal(
  subscriptionId: string,
): Promise<void> {
  try {
    const sub = await cipseqPrisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        userId: true,
        seats: true,
        nextSeats: true,
        currentPeriodEnd: true,
      },
    });
    if (!sub?.currentPeriodEnd) {
      return;
    }
    const wanted = sub.nextSeats ?? sub.seats;
    const stale = await cipseqPrisma.billingInvoice.findMany({
      where: {
        subscriptionId,
        kind: 'PERIOD',
        status: 'issued',
        periodStart: { gte: sub.currentPeriodEnd },
        seats: { not: wanted },
      },
      select: { id: true, providerInvoiceId: true },
    });
    for (const invoice of stale) {
      // Paid meanwhile (for the old count): applied, and kept.
      const status = await settleInvoice(invoice.providerInvoiceId, {
        cancel: true,
        source: 'renewal',
      });
      if (status !== 'cancelled') {
        continue;
      }
      await cipseqPrisma.$transaction(async (tx) => {
        const { count } = await tx.billingInvoice.updateMany({
          where: { id: invoice.id, status: 'issued' },
          data: { status: 'cancelled' },
        });
        if (count > 0) {
          await auditEvent(
            sub.userId,
            'billing.invoice_cancelled',
            null,
            {
              subscriptionId,
              invoiceId: invoice.id,
              kind: 'PERIOD',
              reason: 'seats_changed',
            },
            tx,
          );
        }
      });
    }
  } catch (error) {
    logger.error(
      `Could not replace the renewal invoice of subscription ${subscriptionId}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  }
}

export interface SeatActor {
  userId: string;
  source: 'user' | 'admin';
  auditExtra?: Record<string, unknown>;
}

// More seats now, paid for the rest of the period; fewer from the next
// period. With payment terms, added seats apply at once and the invoice is due
// later. Returns the invoice to pay, if there is one.
export async function changeSeats(
  ownerUserId: string,
  seats: number,
  actor: SeatActor,
  now = new Date(),
): Promise<InvoiceView | null> {
  const sub = await cipseqPrisma.subscription.findFirst({
    where: { userId: ownerUserId, status: { in: LIVE } },
    select: {
      id: true,
      status: true,
      collection: true,
      seats: true,
      nextSeats: true,
      paymentTermsDays: true,
      currentPeriodStart: true,
      currentPeriodEnd: true,
      price: {
        select: {
          id: true,
          period: true,
          currency: true,
          amountMinor: true,
          plan: { select: { code: true, name: true } },
        },
      },
    },
  });
  if (!sub) {
    throw new NotFoundException('No subscription');
  }
  if (sub.collection !== 'INVOICE') {
    throw conflict(
      SEAT_CHANGE_UNSUPPORTED,
      'Seats can only be changed on a company plan',
    );
  }
  const start = sub.currentPeriodStart;
  const end = sub.currentPeriodEnd;
  if (sub.status !== 'ACTIVE' || !start || !end || end <= now) {
    throw conflict(
      SEAT_CHANGE_UNSUPPORTED,
      'Seats can be changed once the subscription is active and its current period is paid',
    );
  }
  const audit = (
    tx: Client,
    effective: 'NOW' | 'NEXT_PERIOD',
    extra: Record<string, unknown>,
  ) =>
    auditEvent(
      actor.userId,
      'billing.seats_changed',
      null,
      {
        subscriptionId: sub.id,
        from: sub.seats,
        to: seats,
        effective,
        source: actor.source,
        ...extra,
        ...actor.auditExtra,
      },
      tx,
    );

  if (seats <= sub.seats) {
    // Fewer seats, or back to the current count: from the next period.
    const nextSeats = seats === sub.seats ? null : seats;
    if (nextSeats === sub.nextSeats) {
      return null;
    }
    if (nextSeats !== null) {
      await assertSeatsCover(ownerUserId, nextSeats);
    }
    await cipseqPrisma.$transaction(async (tx) => {
      await lockSubscription(tx, sub.id);
      await tx.subscription.update({
        where: { id: sub.id },
        data: { nextSeats },
      });
      await tx.seatChange.create({
        data: {
          subscriptionId: sub.id,
          fromSeats: sub.nextSeats ?? sub.seats,
          toSeats: seats,
          effective: 'NEXT_PERIOD',
          requestedByUserId: actor.userId,
        },
      });
      await audit(tx, 'NEXT_PERIOD', {});
    });
    logger.log(`Subscription ${sub.id}: ${seats} seats from the next period`);
    await cancelStaleRenewal(sub.id);
    return null;
  }

  const provider = billingProvider();
  const added = seats - sub.seats;
  const prorated = proratedAmount(
    sub.price.amountMinor,
    added,
    start,
    end,
    now,
  );
  const amount = prorated < MIN_INVOICE_MINOR ? MIN_INVOICE_MINOR : prorated;
  const daysLeft = Math.ceil((end.getTime() - now.getTime()) / DAY_MS);
  const terms = sub.paymentTermsDays;
  const dueAt =
    terms > 0
      ? plusDays(now, terms)
      : new Date(Math.max(end.getTime(), now.getTime() + HOUR_MS));
  const customer = await cipseqPrisma.billingCustomer.findUniqueOrThrow({
    where: { userId: ownerUserId },
    select: { providerCustomerId: true },
  });
  // An unpaid seats invoice is replaced, not added to.
  const replaced = await cipseqPrisma.billingInvoice.findMany({
    where: { subscriptionId: sub.id, kind: 'SEATS', status: 'issued' },
    select: { id: true, providerInvoiceId: true },
  });
  for (const invoice of replaced) {
    await provider.cancelInvoice(invoice.providerInvoiceId);
  }
  const issued = await provider.createInvoice({
    providerCustomerId: customer.providerCustomerId,
    line: {
      name: `${sub.price.plan.name}: ${added} more ${added === 1 ? 'seat' : 'seats'}`,
      description: `${daysLeft} days left of the ${PERIOD_WORD[sub.price.period]} ending ${end.toISOString().slice(0, 10)}`,
      unitAmountMinor: amount,
      quantity: 1,
    },
    currency: sub.price.currency,
    expireBy: payableUntil(dueAt, terms),
    notes: { userId: ownerUserId, subscriptionId: sub.id, kind: 'SEATS' },
  });
  const invoiceId = await cipseqPrisma.$transaction(async (tx) => {
    await lockSubscription(tx, sub.id);
    await tx.billingInvoice.updateMany({
      where: { id: { in: replaced.map(({ id }) => id) }, status: 'issued' },
      data: { status: 'cancelled' },
    });
    const row = await tx.billingInvoice.create({
      data: {
        subscriptionId: sub.id,
        userId: ownerUserId,
        kind: 'SEATS',
        providerInvoiceId: issued.providerInvoiceId,
        providerOrderId: issued.providerOrderId,
        amountMinor: issued.amountMinor,
        taxMinor: issued.taxMinor,
        currency: issued.currency,
        status: 'issued',
        seats,
        periodStart: now,
        periodEnd: end,
        dueAt,
        invoiceUrl: issued.invoiceUrl,
      },
      select: { id: true },
    });
    await tx.seatChange.create({
      data: {
        subscriptionId: sub.id,
        fromSeats: sub.seats,
        toSeats: seats,
        effective: 'NOW',
        invoiceId: row.id,
        requestedByUserId: actor.userId,
      },
    });
    await tx.subscription.update({
      where: { id: sub.id },
      // A lower count chosen for the next period no longer applies.
      data: terms > 0 ? { seats, nextSeats: null } : { nextSeats: null },
    });
    await audit(tx, 'NOW', {
      invoiceId: row.id,
      amountMinor: String(issued.amountMinor),
    });
    return row.id;
  });
  logger.log(
    `Subscription ${sub.id}: ${added} seats added, invoice ${invoiceId}`,
  );
  if (terms > 0) {
    clearPaidPlanCache(ownerUserId);
    await cancelStaleRenewal(sub.id);
  }
  const row = await cipseqPrisma.billingInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: INVOICE_VIEW_FIELDS,
  });
  return toInvoiceView(row);
}

// Cancel at the end of the period: no further invoice, and an unpaid one for
// the next period is cancelled.
export async function cancelInvoiceSubscription(
  subscriptionId: string,
  userId: string,
  planCode: string,
  now = new Date(),
): Promise<void> {
  await cipseqPrisma.$transaction(async (tx) => {
    await lockSubscription(tx, subscriptionId);
    await tx.subscription.update({
      where: { id: subscriptionId },
      data: { cancelAtPeriodEnd: true, cancelledAt: now },
    });
    await auditEvent(
      userId,
      'subscription.cancel_requested',
      null,
      { subscriptionId, planCode, source: 'user' },
      tx,
    );
  });
  const next = await cipseqPrisma.billingInvoice.findMany({
    where: {
      subscriptionId,
      kind: 'PERIOD',
      status: 'issued',
      periodStart: { gt: now },
    },
    select: { id: true, providerInvoiceId: true },
  });
  for (const invoice of next) {
    await billingProvider().cancelInvoice(invoice.providerInvoiceId);
    await cipseqPrisma.billingInvoice.updateMany({
      where: { id: invoice.id, status: 'issued' },
      data: { status: 'cancelled' },
    });
  }
  clearPaidPlanCache(userId);
}

// ---------------------------------------------------------------- renewals

export interface RenewalRun {
  issued: number;
  rolled: number;
  lapsed: number;
  expired: number;
  reminded: number;
}

// Every hour: issue the next period's invoices, start periods with payment
// terms, put unpaid ones into grace and then end them, and tell the master
// accounts about overdue invoices with payment terms. Safe to run twice: a
// period has one live invoice (a partial unique index), and each change is
// made under the subscription's lock.
export async function runInvoiceRenewals(
  now = new Date(),
): Promise<RenewalRun> {
  const run: RenewalRun = {
    issued: 0,
    rolled: 0,
    lapsed: 0,
    expired: 0,
    reminded: 0,
  };
  const live = await cipseqPrisma.subscription.findMany({
    where: {
      collection: 'INVOICE',
      status: { in: ['ACTIVE', 'PENDING'] },
      currentPeriodEnd: { not: null },
    },
    select: {
      id: true,
      userId: true,
      status: true,
      seats: true,
      nextSeats: true,
      paymentTermsDays: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: true,
      price: {
        select: {
          id: true,
          period: true,
          currency: true,
          amountMinor: true,
          plan: { select: { code: true, name: true } },
        },
      },
    },
  });
  for (const sub of live) {
    try {
      const end = sub.currentPeriodEnd!;
      if (
        !sub.cancelAtPeriodEnd &&
        end.getTime() - now.getTime() <= renewalNoticeDays() * DAY_MS &&
        (await issueRenewal(sub, end))
      ) {
        run.issued++;
      }
      if (end <= now) {
        const result = await endOfPeriod(sub, end, now);
        if (result) {
          run[result]++;
        }
      }
    } catch (error) {
      logger.error(
        `Renewal of subscription ${sub.id} failed: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }
  run.expired += await expireAbandoned(now);
  run.reminded += await remindOverdue(now);
  return run;
}

async function issueRenewal(
  sub: {
    id: string;
    userId: string;
    seats: number;
    nextSeats: number | null;
    paymentTermsDays: number;
    price: PriceForInvoice;
  },
  start: Date,
): Promise<boolean> {
  const exists = await cipseqPrisma.billingInvoice.findFirst({
    where: {
      subscriptionId: sub.id,
      kind: 'PERIOD',
      periodStart: start,
      status: { in: ['issued', 'paid'] },
    },
    select: { id: true },
  });
  if (exists) {
    return false;
  }
  const customer = await cipseqPrisma.billingCustomer.findUnique({
    where: { userId: sub.userId },
    select: { providerCustomerId: true },
  });
  if (!customer) {
    logger.warn(`Subscription ${sub.id} has no billing customer to invoice`);
    return false;
  }
  const seats = sub.nextSeats ?? sub.seats;
  const end = addPeriod(start, sub.price.period);
  const terms = sub.paymentTermsDays;
  const dueAt = plusDays(start, terms);
  // Paid in advance, it can still be paid during the grace days.
  const expireBy =
    terms > 0
      ? payableUntil(dueAt, terms)
      : plusDays(start, RENEWAL_GRACE_DAYS);
  const provider = billingProvider();
  const issued = await provider.createInvoice({
    providerCustomerId: customer.providerCustomerId,
    line: periodLine(sub.price, seats),
    currency: sub.price.currency,
    expireBy,
    notes: { userId: sub.userId, subscriptionId: sub.id, kind: 'PERIOD' },
  });
  try {
    await cipseqPrisma.$transaction(async (tx) => {
      await lockSubscription(tx, sub.id);
      const row = await tx.billingInvoice.create({
        data: {
          subscriptionId: sub.id,
          userId: sub.userId,
          kind: 'PERIOD',
          providerInvoiceId: issued.providerInvoiceId,
          providerOrderId: issued.providerOrderId,
          amountMinor: issued.amountMinor,
          taxMinor: issued.taxMinor,
          currency: issued.currency,
          status: 'issued',
          seats,
          periodStart: start,
          periodEnd: end,
          dueAt,
          invoiceUrl: issued.invoiceUrl,
        },
        select: { id: true },
      });
      await auditEvent(
        sub.userId,
        'billing.invoice_issued',
        null,
        {
          subscriptionId: sub.id,
          invoiceId: row.id,
          kind: 'PERIOD',
          seats,
          amountMinor: String(issued.amountMinor),
          source: 'renewal',
        },
        tx,
      );
    });
  } catch (error) {
    // Another instance issued it first.
    await provider
      .cancelInvoice(issued.providerInvoiceId)
      .catch(() => undefined);
    if (isUniqueViolation(error)) {
      return false;
    }
    throw error;
  }
  logger.log(`Renewal invoice issued for subscription ${sub.id}`);
  return true;
}

// The period has ended. The next one starts if its invoice was paid ahead, or,
// with payment terms, once it's issued; otherwise the grace days, then the
// end. A cancelled subscription simply ends.
async function endOfPeriod(
  sub: {
    id: string;
    userId: string;
    status: SubscriptionStatus;
    paymentTermsDays: number;
    cancelAtPeriodEnd: boolean;
    price: { plan: { code: string; name: string } };
  },
  end: Date,
  now: Date,
): Promise<'rolled' | 'lapsed' | 'expired' | null> {
  const next = sub.cancelAtPeriodEnd
    ? null
    : await cipseqPrisma.billingInvoice.findFirst({
        where: {
          subscriptionId: sub.id,
          kind: 'PERIOD',
          periodStart: end,
          status: { in: ['issued', 'paid'] },
        },
        select: {
          id: true,
          status: true,
          providerInvoiceId: true,
          seats: true,
          periodEnd: true,
        },
      });
  let to: SubscriptionStatus;
  let result: 'rolled' | 'lapsed' | 'expired';
  if (next && (next.status === 'paid' || sub.paymentTermsDays > 0)) {
    to = 'ACTIVE';
    result = 'rolled';
  } else if (sub.cancelAtPeriodEnd) {
    to = 'CANCELLED';
    result = 'expired';
  } else if (now.getTime() < end.getTime() + RENEWAL_GRACE_DAYS * DAY_MS) {
    if (sub.status === 'PENDING') {
      return null;
    }
    to = 'PENDING';
    result = 'lapsed';
  } else {
    to = 'EXPIRED';
    result = 'expired';
  }
  if (to === 'EXPIRED' && next?.status === 'issued') {
    // Asked first: an invoice paid with its webhook lost starts the period
    // instead. Throws while Razorpay can't answer, and the next run tries
    // again, so a paid invoice is never marked cancelled.
    const status = await settleInvoice(next.providerInvoiceId, {
      cancel: true,
      source: 'renewal',
    });
    if (status === 'paid') {
      return 'rolled';
    }
  }
  const change = await cipseqPrisma.$transaction(async (tx) => {
    await lockSubscription(tx, sub.id);
    const current = await tx.subscription.findUniqueOrThrow({
      where: { id: sub.id },
      select: { status: true, currentPeriodEnd: true },
    });
    // Paid or changed meanwhile.
    if (
      current.status !== sub.status ||
      current.currentPeriodEnd?.getTime() !== end.getTime()
    ) {
      return null;
    }
    if (result === 'rolled') {
      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          currentPeriodStart: end,
          currentPeriodEnd: next!.periodEnd,
          seats: next!.seats ?? undefined,
          nextSeats: null,
          ...(sub.status === 'ACTIVE' ? {} : { status: 'ACTIVE' }),
        },
      });
    } else {
      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          status: to,
          ...(to === 'PENDING' ? {} : { endedAt: end }),
        },
      });
      if (to === 'EXPIRED' && next) {
        await tx.billingInvoice.updateMany({
          where: { id: next.id, status: 'issued' },
          data: { status: 'cancelled' },
        });
      }
    }
    if (sub.status !== to) {
      await auditEvent(
        sub.userId,
        'subscription.status_changed',
        null,
        {
          subscriptionId: sub.id,
          planCode: sub.price.plan.code,
          from: sub.status,
          to,
          source: 'renewal',
        },
        tx,
      );
    }
    return {
      userId: sub.userId,
      planName: sub.price.plan.name,
      from: sub.status,
      to,
      currentPeriodEnd: result === 'rolled' ? next!.periodEnd : end,
      byInvoice: true,
    } satisfies StateChange;
  });
  if (!change) {
    return null;
  }
  clearPaidPlanCache(sub.userId);
  afterChange(change.from === change.to ? null : change);
  return result;
}

// A first invoice never paid: Razorpay's invoice.expired normally ends the
// subscription; this catches a lost webhook a day later. One paid with its
// webhook lost is applied instead (endUnpaidSubscription asks first).
async function expireAbandoned(now: Date): Promise<number> {
  const abandoned = await cipseqPrisma.subscription.findMany({
    where: {
      collection: 'INVOICE',
      status: 'CREATED',
      createdAt: { lt: plusDays(now, -(FIRST_INVOICE_DAYS + 1)) },
    },
    select: { id: true, userId: true },
  });
  let ended = 0;
  for (const sub of abandoned) {
    try {
      if (
        (await endUnpaidSubscription(sub.id, sub.userId, now, 'renewal')) ===
        'ended'
      ) {
        ended++;
      }
    } catch (error) {
      logger.error(
        `Could not end unpaid subscription ${sub.id}: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }
  return ended;
}

// Invoices with payment terms unpaid after their due date: the master
// accounts hear of each once. Nothing is switched off.
async function remindOverdue(now: Date): Promise<number> {
  const overdue = await cipseqPrisma.billingInvoice.findMany({
    where: {
      status: 'issued',
      dueAt: { lt: now },
      remindedAt: null,
      kind: { in: ['PERIOD', 'SEATS'] },
      subscription: { paymentTermsDays: { gt: 0 } },
    },
    select: { id: true, userId: true, amountMinor: true, dueAt: true },
  });
  if (overdue.length === 0) {
    return 0;
  }
  const masters = await findMasterAccounts();
  for (const invoice of overdue) {
    const { count } = await cipseqPrisma.billingInvoice.updateMany({
      where: { id: invoice.id, remindedAt: null },
      data: { remindedAt: now },
    });
    if (count === 0) {
      continue;
    }
    const customer = await customerName(invoice.userId);
    for (const master of masters) {
      mailer.send(
        overdueInvoiceEmail(master, {
          customer,
          amount: formatInr(invoice.amountMinor),
          dueAt: invoice.dueAt!,
          invoiceId: invoice.id,
        }),
        master.id,
      );
    }
  }
  return overdue.length;
}

// Started from main.ts: a minute after startup, then every hour. A run never
// overlaps the last one on this instance, and is skipped while Razorpay isn't
// configured (nothing could have been issued).
export function scheduleInvoiceRenewals(): void {
  let running = false;
  const tick = async () => {
    if (running || !razorpayConfig()) {
      return;
    }
    running = true;
    try {
      await runInvoiceRenewals();
    } catch (error) {
      logger.error(
        `Invoice renewals failed: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    } finally {
      running = false;
    }
  };
  setTimeout(() => void tick(), 60_000).unref();
  setInterval(() => void tick(), RUN_EVERY_MS).unref();
}
