import { NotFoundException } from '@nestjs/common';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import { listAlerts, toAlertView } from './alerts.js';
import { INVOICE_VIEW_FIELDS, toInvoiceView } from './company-billing.js';
import { billingProvider } from './razorpay.js';
import { reconcileUser } from './reconcile.js';
import { invoiceForPayment, listRefunds, toRefundView } from './refunds.js';
import type {
  CustomerBillingResponse,
  DisputeResponse,
  PaymentLookupResponse,
  ResyncResponse,
  SupportInvoiceResponse,
} from './support.dto.js';

// For the admin dashboard's billing support (admin API key): one customer's
// whole billing story, one Razorpay payment, and a re-sync from Razorpay. What
// to answer "my money was cut and nothing happened".

const SUBSCRIPTIONS_MAX = 20;
const INVOICES_MAX = 100;
const EVENTS_MAX = 50;

const SUPPORT_INVOICE_FIELDS = {
  ...INVOICE_VIEW_FIELDS,
  providerInvoiceId: true,
  providerPaymentId: true,
  createdAt: true,
} as const;

const toSupportInvoice = ({
  providerInvoiceId,
  providerPaymentId,
  createdAt,
  ...row
}: Parameters<typeof toInvoiceView>[0] & {
  providerInvoiceId: string;
  providerPaymentId: string | null;
  createdAt: Date;
}): SupportInvoiceResponse => ({
  ...toInvoiceView(row),
  providerInvoiceId,
  providerPaymentId,
  createdAt,
});

const DISPUTE_FIELDS = {
  providerDisputeId: true,
  providerPaymentId: true,
  invoiceId: true,
  amountMinor: true,
  currency: true,
  status: true,
  reasonCode: true,
  respondBy: true,
  createdAt: true,
  updatedAt: true,
} as const;

const toDispute = (row: {
  providerDisputeId: string;
  providerPaymentId: string;
  invoiceId: string | null;
  amountMinor: bigint;
  currency: string;
  status: string;
  reasonCode: string | null;
  respondBy: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): DisputeResponse => ({ ...row, amountMinor: Number(row.amountMinor) });

async function findUserId(query: {
  email?: string;
  userId?: string;
}): Promise<string> {
  const user = await prisma.user.findFirst({
    where: query.userId
      ? { id: query.userId }
      : { email: { equals: query.email, mode: 'insensitive' } },
    select: { id: true },
  });
  if (!user) {
    throw new NotFoundException('No such account');
  }
  return user.id;
}

export async function customerBilling(query: {
  email?: string;
  userId?: string;
}): Promise<CustomerBillingResponse> {
  const userId = await findUserId(query);
  const [user, profile, subscriptions, invoices, refunds, alerts, disputes] =
    await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { name: true, email: true },
      }),
      prisma.accountProfile.findUnique({
        where: { userId },
        select: { accountType: true, companyName: true },
      }),
      cipseqPrisma.subscription.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: SUBSCRIPTIONS_MAX,
        select: {
          id: true,
          status: true,
          collection: true,
          providerSubscriptionId: true,
          seats: true,
          currentPeriodStart: true,
          currentPeriodEnd: true,
          cancelAtPeriodEnd: true,
          endedAt: true,
          createdAt: true,
          price: { select: { plan: { select: { code: true } } } },
        },
      }),
      cipseqPrisma.billingInvoice.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: INVOICES_MAX,
        select: SUPPORT_INVOICE_FIELDS,
      }),
      listRefunds(userId),
      listAlerts('all', userId),
      cipseqPrisma.billingDispute.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        select: DISPUTE_FIELDS,
      }),
    ]);
  const providerSubscriptionIds = subscriptions
    .map(({ providerSubscriptionId }) => providerSubscriptionId)
    .filter((id): id is string => id !== null);
  const paymentIds = invoices
    .map(({ providerPaymentId }) => providerPaymentId)
    .filter((id): id is string => id !== null);
  const events = await cipseqPrisma.paymentEvent.findMany({
    where: {
      OR: [
        { userId },
        { subscriptionId: { in: providerSubscriptionIds } },
        { providerPaymentId: { in: paymentIds } },
      ],
    },
    orderBy: { receivedAt: 'desc' },
    take: EVENTS_MAX,
    select: {
      type: true,
      providerPaymentId: true,
      subscriptionId: true,
      receivedAt: true,
    },
  });
  return {
    userId,
    email: user?.email ?? null,
    name: user?.name ?? null,
    accountType: profile?.accountType ?? null,
    companyName: profile?.companyName ?? null,
    subscriptions: subscriptions.map(({ price, ...row }) => ({
      ...row,
      planCode: price.plan.code,
    })),
    invoices: invoices.map(toSupportInvoice),
    refunds,
    alerts,
    disputes: disputes.map(toDispute),
    paymentEvents: events.map(({ subscriptionId, ...event }) => ({
      ...event,
      providerSubscriptionId: subscriptionId,
    })),
  };
}

export async function resyncCustomer(userId: string): Promise<ResyncResponse> {
  await findUserId({ userId });
  const run = await reconcileUser(userId);
  return { ...run, customer: await customerBilling({ userId }) };
}

// "Was this customer charged?" Read from Razorpay now, beside what the
// gateway holds for it.
export async function lookupPayment(
  providerPaymentId: string,
): Promise<PaymentLookupResponse> {
  const payment = await billingProvider().fetchPayment(providerPaymentId);
  const found = await invoiceForPayment(cipseqPrisma, payment);
  const [invoice, refunds, disputes, alerts] = await Promise.all([
    found
      ? cipseqPrisma.billingInvoice.findUnique({
          where: { id: found.id },
          select: SUPPORT_INVOICE_FIELDS,
        })
      : null,
    cipseqPrisma.billingRefund.findMany({
      where: { providerPaymentId },
      orderBy: { createdAt: 'desc' },
      select: {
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
      },
    }),
    cipseqPrisma.billingDispute.findMany({
      where: { providerPaymentId },
      orderBy: { createdAt: 'desc' },
      select: DISPUTE_FIELDS,
    }),
    cipseqPrisma.billingAlert.findMany({
      where: { providerPaymentId },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  return {
    payment: {
      ...payment,
      amountMinor: Number(payment.amountMinor),
      refundedMinor: Number(payment.refundedMinor),
    },
    ours: found !== null,
    userId: found?.userId ?? null,
    invoice: invoice ? toSupportInvoice(invoice) : null,
    refunds: refunds.map(toRefundView),
    disputes: disputes.map(toDispute),
    alerts: alerts.map(toAlertView),
    summary: summarize(payment, invoice?.status ?? null, found !== null),
  };
}

function summarize(
  payment: { status: string; captured: boolean; refundedMinor: bigint },
  invoiceStatus: string | null,
  ours: boolean,
): string {
  if (payment.status === 'failed') {
    return 'Failed: nothing was taken. If the bank debited the customer, it reverses the debit by itself, usually within 5–7 working days';
  }
  if (!payment.captured) {
    return 'Authorized but never captured: Razorpay returns it to the customer by itself, usually within 5–7 working days';
  }
  if (payment.refundedMinor > 0n) {
    return payment.status === 'refunded'
      ? 'Captured, then refunded in full'
      : 'Captured, then refunded in part';
  }
  if (!ours) {
    return "Captured, but it paid nothing Cipherion issued: it may belong to another product on the same Razorpay account, or its invoice hasn't reached Cipherion. Re-sync the customer";
  }
  if (invoiceStatus === 'paid') {
    return 'Captured and applied';
  }
  if (invoiceStatus === 'paid_late') {
    return 'Captured after Cipherion had cancelled what it paid for: see the alert, and refund it';
  }
  return 'Captured, but not applied yet: re-sync the customer';
}
