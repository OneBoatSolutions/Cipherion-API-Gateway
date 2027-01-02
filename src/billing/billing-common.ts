import { ConflictException, Logger } from '@nestjs/common';
import {
  subscriptionEmail,
  type SubscriptionEmailKind,
} from '../auth/emails.js';
import { loadPhoneNumber } from '../dashboard/contact.js';
import type { SubscriptionStatus } from '../generated/cipseq/enums.js';
import { Prisma } from '../generated/cipseq/client.js';
import type { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { clearPaidPlanCache } from './paid-plan.js';

// What the autopay path (subscriptions.ts) and the invoice path
// (company-billing.ts) share.

const logger = new Logger('Billing');

export const ACCOUNT_TYPE_REQUIRED = 'ACCOUNT_TYPE_REQUIRED';
export const ACCOUNT_TYPE_MISMATCH = 'ACCOUNT_TYPE_MISMATCH';
export const PHONE_REQUIRED = 'PHONE_REQUIRED';
export const BILLING_DETAILS_REQUIRED = 'BILLING_DETAILS_REQUIRED';
export const SUBSCRIPTION_EXISTS = 'SUBSCRIPTION_EXISTS';

// Covered by the partial unique index: one per user.
export const LIVE: SubscriptionStatus[] = [
  'CREATED',
  'AUTHENTICATED',
  'ACTIVE',
  'PENDING',
];
export const ENDED: SubscriptionStatus[] = [
  'CANCELLED',
  'COMPLETED',
  'EXPIRED',
];

export interface BillingUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
}

export type Client = Pick<
  typeof cipseqPrisma,
  | '$executeRaw'
  | 'subscription'
  | 'billingInvoice'
  | 'seatChange'
  | 'paymentEvent'
  | 'auditEvent'
  | 'billingAlert'
  | 'billingRefund'
  | 'billingDispute'
>;

export const formatInr = (amountMinor: bigint | number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(
    Number(amountMinor) / 100,
  );

// The company's name, or the account's name, for emails to the master
// accounts. Never the email address.
export async function customerName(userId: string | null): Promise<string> {
  if (!userId) {
    return 'An unknown customer';
  }
  const [user, profile] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    prisma.accountProfile.findUnique({
      where: { userId },
      select: { companyName: true },
    }),
  ]);
  return profile?.companyName ?? user?.name ?? 'A customer';
}

export const conflict = (
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) =>
  new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code,
    message,
    ...extra,
  });

export const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

// The payment provider asks for a phone number on every payment, so paying for a
// plan needs one on the profile (PATCH /dashboard/profile). The free plan doesn't.
export async function requirePhoneNumber(userId: string): Promise<string> {
  const phoneNumber = await loadPhoneNumber(userId);
  if (!phoneNumber) {
    throw conflict(
      PHONE_REQUIRED,
      'Add a phone number to your profile before paying for a plan',
    );
  }
  return phoneNumber;
}

export interface StateChange {
  userId: string;
  planName: string;
  from: SubscriptionStatus;
  to: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  byInvoice: boolean;
}

// After the commit: the cached tier, the log line and the email.
export function afterChange(change: StateChange | null): void {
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
      byInvoice: change.byInvoice,
    });
  }
}

export function emailFor(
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

// Not awaited, like every email. The address is looked up here and never
// logged.
export function sendSubscriptionEmail(
  userId: string,
  details: {
    kind: SubscriptionEmailKind;
    planName: string;
    periodEnd: Date | null;
    byInvoice?: boolean;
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
