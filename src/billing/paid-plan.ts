import type { PlanLimit } from '../cipseq/plan-limits.js';
import { freePlanSeedLimits } from '../config/free-plan.js';
import type {
  BillingCollection,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';

// Which paid tier, if any, sets a user's limits. Read on every limit check, so
// it's kept per user for a short while; a webhook or a change made here clears
// that user's entry, and the other gateway instances catch up within CACHE_MS.

// A renewal can be late by a day or two while the provider retries the
// payment; the tier stays this long after the paid period ends.
export const RENEWAL_GRACE_DAYS = 3;
const DAY_MS = 86_400_000;
const CACHE_MS = 30_000;
const CACHE_MAX = 10_000;

export type PlanLimitValues = Record<PlanLimit, number | null>;

export interface PaidPlan {
  code: string;
  name: string;
  limits: PlanLimitValues;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  collection: BillingCollection;
  // A company tier's paid seats (src/billing/seats.ts); null for an
  // individual tier, which has no seat limit.
  seats: number | null;
}

export const PLAN_LIMIT_FIELDS = {
  maxProjects: true,
  maxGroupsPerProject: true,
  maxPeoplePerGroup: true,
  maxDevices: true,
  maxEncryptionsPerMonth: true,
  maxDecryptionsPerMonth: true,
} as const;

export interface PlanLimitColumns {
  maxProjects: number | null;
  maxGroupsPerProject: number | null;
  maxPeoplePerGroup: number | null;
  maxDevices: number | null;
  maxEncryptionsPerMonth: number | null;
  maxDecryptionsPerMonth: number | null;
}

export const toLimits = (plan: PlanLimitColumns): PlanLimitValues => ({
  projects: plan.maxProjects,
  groupsPerProject: plan.maxGroupsPerProject,
  peoplePerGroup: plan.maxPeoplePerGroup,
  devices: plan.maxDevices,
  encryptionsPerMonth: plan.maxEncryptionsPerMonth,
  decryptionsPerMonth: plan.maxDecryptionsPerMonth,
});

const cache = new Map<string, { value: PaidPlan | null; until: number }>();

// The free plan: everyone without a live subscription. A billingPlan row like
// any tier, edited from the admin dashboard, but never sold, so it has no
// prices and can't be deactivated.
export const FREE_PLAN_CODE = 'free';

export interface FreePlan {
  name: string;
  limits: PlanLimitValues;
}

// For e2e tests only (test/setup-e2e.ts): limits used instead of the row, so
// the tests never change the shared database's free plan.
export const FREE_PLAN_OVERRIDE: { limits: PlanLimitValues | null } = {
  limits: null,
};

let freeCache: { value: FreePlan; until: number } | null = null;

// No userId: every user, and the free plan too (a tier changed).
export function clearPaidPlanCache(userId?: string): void {
  if (userId === undefined) {
    cache.clear();
    freeCache = null;
  } else {
    cache.delete(userId);
  }
}

// Created once, the first time the gateway starts without it, from the
// FREE_PLAN_MAX_* variables. After that the row is the only source.
export async function ensureFreePlan(): Promise<void> {
  await cipseqPrisma.billingPlan.upsert({
    where: { code: FREE_PLAN_CODE },
    create: {
      code: FREE_PLAN_CODE,
      name: 'Free',
      sortOrder: 0,
      ...freePlanSeedLimits(),
    },
    update: {},
  });
}

// Read on every limit check of a free user, so kept for CACHE_MS. Without the
// row (a database the gateway hasn't started on yet), the seed limits.
export async function freePlan(now = new Date()): Promise<FreePlan> {
  if (FREE_PLAN_OVERRIDE.limits) {
    return { name: 'Free', limits: FREE_PLAN_OVERRIDE.limits };
  }
  if (freeCache && freeCache.until > now.getTime()) {
    return freeCache.value;
  }
  const row = await cipseqPrisma.billingPlan.findUnique({
    where: { code: FREE_PLAN_CODE },
    select: { name: true, ...PLAN_LIMIT_FIELDS },
  });
  const value: FreePlan = row
    ? { name: row.name, limits: toLimits(row) }
    : { name: 'Free', limits: toLimits(freePlanSeedLimits()) };
  freeCache = { value, until: now.getTime() + CACHE_MS };
  return value;
}

// The subscriptions that give their tier now (see paidPlanFor()). Shared with
// paidTiers(), so a list of users shows the plan their limits follow.
export function liveSubscriptionWhere(now: Date) {
  const graceStart = new Date(now.getTime() - RENEWAL_GRACE_DAYS * DAY_MS);
  return {
    OR: [
      {
        status: { in: ['ACTIVE', 'PENDING'] as SubscriptionStatus[] },
        cancelAtPeriodEnd: false,
        currentPeriodEnd: { gt: graceStart },
      },
      {
        status: {
          in: [
            'ACTIVE',
            'PENDING',
            'CANCELLED',
            'COMPLETED',
          ] as SubscriptionStatus[],
        },
        currentPeriodEnd: { gt: now },
      },
    ],
  };
}

// Each paying user's tier now, for many users at once: the given ones, or
// every paying user. Like paidPlanFor(), the subscription ending last wins.
// Not cached: for admin lists, not limit checks.
export async function paidTiers(
  now = new Date(),
  userIds?: string[],
): Promise<Map<string, { code: string; name: string }>> {
  if (userIds?.length === 0) {
    return new Map();
  }
  const rows = await cipseqPrisma.subscription.findMany({
    where: {
      ...(userIds && { userId: { in: userIds } }),
      ...liveSubscriptionWhere(now),
    },
    orderBy: { currentPeriodEnd: 'desc' },
    select: {
      userId: true,
      price: { select: { plan: { select: { code: true, name: true } } } },
    },
  });
  const tiers = new Map<string, { code: string; name: string }>();
  for (const row of rows) {
    if (!tiers.has(row.userId)) {
      tiers.set(row.userId, row.price.plan);
    }
  }
  return tiers;
}

// The tier holds while the subscription is live and its paid period (plus
// the grace for a renewal being retried) hasn't ended. A cancelled one keeps
// its tier to the end of what was paid, with no grace. Checking the period
// end, not only the status, means a missed webhook can't keep a tier forever.
export async function paidPlanFor(
  userId: string,
  now = new Date(),
): Promise<PaidPlan | null> {
  const hit = cache.get(userId);
  if (hit && hit.until > now.getTime()) {
    return hit.value;
  }
  const row = await cipseqPrisma.subscription.findFirst({
    where: { userId, ...liveSubscriptionWhere(now) },
    orderBy: { currentPeriodEnd: 'desc' },
    select: {
      status: true,
      currentPeriodEnd: true,
      cancelAtPeriodEnd: true,
      collection: true,
      seats: true,
      price: {
        select: {
          plan: {
            select: {
              code: true,
              name: true,
              accountType: true,
              ...PLAN_LIMIT_FIELDS,
            },
          },
        },
      },
    },
  });
  const value: PaidPlan | null = row
    ? {
        code: row.price.plan.code,
        name: row.price.plan.name,
        limits: toLimits(row.price.plan),
        status: row.status,
        currentPeriodEnd: row.currentPeriodEnd,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        collection: row.collection,
        seats: row.price.plan.accountType === 'COMPANY' ? row.seats : null,
      }
    : null;
  if (cache.size >= CACHE_MAX) {
    cache.clear();
  }
  cache.set(userId, { value, until: now.getTime() + CACHE_MS });
  return value;
}
