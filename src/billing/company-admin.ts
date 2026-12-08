import { NotFoundException } from '@nestjs/common';
import { auditEvent } from '../cipseq/audit.js';
import { isMaster } from '../cipseq/plan-limits.js';
import { loadAccountType } from '../dashboard/account-type.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import {
  ACCOUNT_TYPE_MISMATCH,
  BILLING_DETAILS_REQUIRED,
  conflict,
  LIVE,
  requirePhoneNumber,
  SUBSCRIPTION_EXISTS,
} from './billing-common.js';
import type {
  CompanySubscriptionResponse,
  CreateCompanySubscriptionDto,
  UpdateCompanySubscriptionDto,
} from './billing.dto.js';
import {
  changeSeats,
  endUnpaidSubscription,
  INVOICE_VIEW_FIELDS,
  subscribeByInvoice,
  toInvoiceView,
} from './company-billing.js';
import { clearPaidPlanCache } from './paid-plan.js';
import { formatAmount, keyOwner, notifyMasters } from './plans.js';
import { countSeatsUsed } from './seats.js';

// Company plans set up from the admin dashboard with an admin API key: a
// negotiated price (a price `forUserId` the company), payment terms, or both.
// Each change is audited under the key's creator and emailed to every master
// account, like the tiers and prices.

const LIST_MAX = 500;

const SUBSCRIPTION_FIELDS = {
  id: true,
  userId: true,
  status: true,
  collection: true,
  seats: true,
  nextSeats: true,
  paymentTermsDays: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  price: {
    select: {
      period: true,
      currency: true,
      amountMinor: true,
      plan: { select: { code: true, name: true } },
    },
  },
} as const;

async function toResponse(
  row: Awaited<ReturnType<typeof findSubscription>> & object,
): Promise<CompanySubscriptionResponse> {
  const [user, profile, seatsUsed, unpaid] = await Promise.all([
    prisma.user.findUnique({
      where: { id: row.userId },
      select: { email: true },
    }),
    prisma.accountProfile.findUnique({
      where: { userId: row.userId },
      select: { companyName: true },
    }),
    countSeatsUsed(cipseqPrisma, row.userId),
    cipseqPrisma.billingInvoice.findMany({
      where: { subscriptionId: row.id, status: 'issued' },
      orderBy: { createdAt: 'asc' },
      select: INVOICE_VIEW_FIELDS,
    }),
  ]);
  return {
    id: row.id,
    userId: row.userId,
    email: user?.email ?? null,
    companyName: profile?.companyName ?? null,
    status: row.status,
    planCode: row.price.plan.code,
    period: row.price.period,
    pricePerSeatMinor: Number(row.price.amountMinor),
    currency: row.price.currency,
    seats: row.seats,
    nextSeats: row.nextSeats,
    seatsUsed,
    paymentTermsDays: row.paymentTermsDays,
    currentPeriodStart: row.currentPeriodStart,
    currentPeriodEnd: row.currentPeriodEnd,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    unpaidInvoices: unpaid.map(toInvoiceView),
  };
}

const findSubscription = (id: string) =>
  cipseqPrisma.subscription.findFirst({
    where: { id, collection: 'INVOICE' },
    select: SUBSCRIPTION_FIELDS,
  });

async function companySubscription(
  id: string,
): Promise<CompanySubscriptionResponse> {
  const row = await findSubscription(id);
  if (!row) {
    throw new NotFoundException('No such company subscription');
  }
  return toResponse(row);
}

export async function listCompanySubscriptions(): Promise<
  CompanySubscriptionResponse[]
> {
  const rows = await cipseqPrisma.subscription.findMany({
    where: { collection: 'INVOICE', status: { in: LIVE } },
    orderBy: { createdAt: 'desc' },
    take: LIST_MAX,
    select: SUBSCRIPTION_FIELDS,
  });
  return Promise.all(rows.map(toResponse));
}

// The same checks as a company subscribing on its own, then the first invoice.
// Paid in advance, the plan starts when it's paid; with payment terms, now.
export async function createCompanySubscription(
  keyId: string,
  dto: CreateCompanySubscriptionDto,
): Promise<CompanySubscriptionResponse> {
  const key = await keyOwner(keyId);
  const account = await prisma.user.findUnique({
    where: { email: dto.email.toLowerCase() },
    select: { id: true, email: true, emailVerified: true },
  });
  if (!account) {
    throw new NotFoundException('No account with that email');
  }
  if (isMaster(account)) {
    throw conflict(
      'MASTER_ACCOUNT',
      'Master accounts have no limits and need no subscription',
    );
  }
  const { accountType } = await loadAccountType(account.id);
  if (accountType !== 'COMPANY') {
    throw conflict(
      ACCOUNT_TYPE_MISMATCH,
      'The account must be a company account (PUT /dashboard/account-type)',
    );
  }
  await requirePhoneNumber(account.id);
  const customer = await cipseqPrisma.billingCustomer.findUnique({
    where: { userId: account.id },
    select: { providerCustomerId: true },
  });
  if (!customer) {
    throw conflict(
      BILLING_DETAILS_REQUIRED,
      'The company must enter its billing details (PUT /dashboard/billing/details) first',
    );
  }
  const price = await cipseqPrisma.billingPrice.findFirst({
    where: {
      id: dto.priceId,
      active: true,
      collection: 'INVOICE',
      OR: [{ forUserId: null }, { forUserId: account.id }],
    },
    select: {
      id: true,
      period: true,
      currency: true,
      amountMinor: true,
      plan: { select: { code: true, name: true } },
    },
  });
  if (!price) {
    throw new NotFoundException(
      'No such company price, or it is negotiated for another account',
    );
  }
  const live = await cipseqPrisma.subscription.findFirst({
    where: { userId: account.id, status: { in: LIVE } },
    select: { id: true, status: true },
  });
  if (
    live?.status === 'CREATED' &&
    (await endUnpaidSubscription(
      live.id,
      key.createdByUserId,
      new Date(),
      'admin',
    )) === 'paid'
  ) {
    throw conflict(
      SUBSCRIPTION_EXISTS,
      'The account has just paid for the plan it chose. Change its seats or terms instead',
    );
  } else if (live && live.status !== 'CREATED') {
    throw conflict(
      SUBSCRIPTION_EXISTS,
      'The account already has a subscription. Change its seats or terms instead',
    );
  }
  const terms = dto.paymentTermsDays ?? 0;
  const { subscriptionId } = await subscribeByInvoice({
    userId: account.id,
    providerCustomerId: customer.providerCustomerId,
    price,
    seats: dto.seats,
    paymentTermsDays: terms,
    actorUserId: key.createdByUserId,
    auditExtra: { keyId, keyName: key.name },
  });
  notifyMasters(
    [
      `A ${price.plan.name} (${price.plan.code}) subscription for ${dto.seats} seats at ${formatAmount(price.amountMinor, price.currency)} per seat was set up for a company account (subscription ${subscriptionId}), ${terms > 0 ? `with ${terms} days to pay each invoice` : 'paid in advance'}.`,
    ],
    key.name,
  );
  return companySubscription(subscriptionId);
}

export async function updateCompanySubscription(
  keyId: string,
  subscriptionId: string,
  dto: UpdateCompanySubscriptionDto,
): Promise<CompanySubscriptionResponse> {
  const key = await keyOwner(keyId);
  const sub = await findSubscription(subscriptionId);
  if (!sub || !LIVE.includes(sub.status)) {
    throw new NotFoundException('No such company subscription');
  }
  const changes: string[] = [];
  const auditExtra = { keyId, keyName: key.name };
  if (
    dto.paymentTermsDays !== undefined &&
    dto.paymentTermsDays !== sub.paymentTermsDays
  ) {
    await cipseqPrisma.$transaction(async (tx) => {
      await tx.subscription.update({
        where: { id: sub.id },
        data: { paymentTermsDays: dto.paymentTermsDays },
      });
      await auditEvent(
        key.createdByUserId,
        'billing.payment_terms_changed',
        null,
        {
          subscriptionId: sub.id,
          from: sub.paymentTermsDays,
          to: dto.paymentTermsDays!,
          ...auditExtra,
        },
        tx,
      );
    });
    changes.push(
      `Payment terms of subscription ${sub.id} changed from ${sub.paymentTermsDays} to ${dto.paymentTermsDays} days.`,
    );
  }
  if (dto.seats !== undefined) {
    // Payment terms just set apply to this seat change too.
    await changeSeats(sub.userId, dto.seats, {
      userId: key.createdByUserId,
      source: 'admin',
      auditExtra,
    });
    changes.push(
      `Seats of subscription ${sub.id} changed from ${sub.seats} to ${dto.seats}.`,
    );
  }
  if (changes.length > 0) {
    clearPaidPlanCache(sub.userId);
    notifyMasters(changes, key.name);
  }
  return companySubscription(sub.id);
}
