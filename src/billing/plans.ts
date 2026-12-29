import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { billingChangeEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import type { BillingPeriod } from '../generated/cipseq/enums.js';
import { Prisma } from '../generated/cipseq/client.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { adminKeyOwner, findMasterAccounts } from '../master/admin-keys.js';
import type {
  AdminPlanResponse,
  CreatePlanDto,
  PublicPlanResponse,
  UpdatePlanDto,
} from './billing.dto.js';
import { conflict } from './billing-common.js';
import {
  clearPaidPlanCache,
  FREE_PLAN_CODE,
  PLAN_LIMIT_FIELDS,
  toLimits,
} from './paid-plan.js';
import { billingProvider } from './razorpay.js';

// Tiers and their prices, managed from the admin dashboard with an admin API
// key. Every change is audited under the key's creator and emailed to every
// master account, like the Terms and Conditions. A price is never edited.
// The free plan is a tier too (code `free`): its name, description, limits and
// order are edited like any other, but it's everyone without a subscription,
// so it's never sold and never deactivated.

export const CURRENCY = 'INR';
export const FREE_PLAN_FIXED = 'FREE_PLAN_FIXED';

const freePlanFixed = (what: string) =>
  conflict(FREE_PLAN_FIXED, `The free plan ${what}`);
const LIVE_FOR_COUNT = ['AUTHENTICATED', 'ACTIVE', 'PENDING'] as const;

const logger = new Logger('BillingPlans');

const PERIOD_WORDS: Record<BillingPeriod, string> = {
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
};

export const formatAmount = (amountMinor: bigint | number, currency: string) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(
    Number(amountMinor) / 100,
  );

const PRICE_FIELDS = {
  id: true,
  period: true,
  currency: true,
  amountMinor: true,
  collection: true,
  active: true,
  providerPlanId: true,
  forUserId: true,
  createdAt: true,
} as const;

const PLAN_FIELDS = {
  id: true,
  code: true,
  name: true,
  description: true,
  accountType: true,
  active: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
  ...PLAN_LIMIT_FIELDS,
} as const;

const PLAN_ORDER = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
] satisfies Prisma.BillingPlanOrderByWithRelationInput[];

type PlanRow = Prisma.BillingPlanGetPayload<{
  select: typeof PLAN_FIELDS & { prices: { select: typeof PRICE_FIELDS } };
}>;

function toAdminPlan(
  row: PlanRow,
  activeSubscribers: number,
): AdminPlanResponse {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    accountType: row.accountType,
    limits: toLimits(row),
    active: row.active,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    prices: row.prices.map((price) => ({
      ...price,
      amountMinor: Number(price.amountMinor),
    })),
    activeSubscribers,
  };
}

async function activeSubscribersByPlan(
  planIds: string[],
): Promise<Map<string, number>> {
  const rows = await cipseqPrisma.subscription.groupBy({
    by: ['priceId'],
    where: {
      status: { in: [...LIVE_FOR_COUNT] },
      price: { planId: { in: planIds } },
    },
    _count: { _all: true },
  });
  const prices = await cipseqPrisma.billingPrice.findMany({
    where: { id: { in: rows.map(({ priceId }) => priceId) } },
    select: { id: true, planId: true },
  });
  const planOf = new Map(prices.map(({ id, planId }) => [id, planId]));
  const counts = new Map<string, number>();
  for (const row of rows) {
    const planId = planOf.get(row.priceId)!;
    counts.set(planId, (counts.get(planId) ?? 0) + row._count._all);
  }
  return counts;
}

async function adminPlan(planId: string): Promise<AdminPlanResponse> {
  const row = await cipseqPrisma.billingPlan.findUnique({
    where: { id: planId },
    select: {
      ...PLAN_FIELDS,
      prices: { select: PRICE_FIELDS, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) {
    throw new NotFoundException('No such plan');
  }
  const counts = await activeSubscribersByPlan([row.id]);
  return toAdminPlan(row, counts.get(row.id) ?? 0);
}

export async function listPlansForAdmin(): Promise<AdminPlanResponse[]> {
  const rows = await cipseqPrisma.billingPlan.findMany({
    orderBy: PLAN_ORDER,
    select: {
      ...PLAN_FIELDS,
      prices: { select: PRICE_FIELDS, orderBy: { createdAt: 'asc' } },
    },
  });
  const counts = await activeSubscribersByPlan(rows.map(({ id }) => id));
  return rows.map((row) => toAdminPlan(row, counts.get(row.id) ?? 0));
}

// The same for everyone and public, so it's kept in memory this long. A change
// made here clears it; the other gateway instances catch up within this time.
const PUBLIC_PLANS_CACHE_MS = 30_000;

let publicPlans: { value: PublicPlanResponse[]; until: number } | null = null;
let publicPlansLoad: Promise<PublicPlanResponse[]> | null = null;

// Call after the change commits. A load already running may have read the old
// rows, so it's forgotten too: nobody new joins it, and it isn't kept.
export function clearPublicPlansCache(): void {
  publicPlans = null;
  publicPlansLoad = null;
}

// Requests that arrive while the list is loading share that one load. A failed
// load isn't kept, so the next request tries again.
export function listPublicPlans(
  now = Date.now(),
): Promise<PublicPlanResponse[]> {
  if (publicPlans && publicPlans.until > now) {
    return Promise.resolve(publicPlans.value);
  }
  if (publicPlansLoad) {
    return publicPlansLoad;
  }
  const load = loadPublicPlans()
    .then((value) => {
      if (publicPlansLoad === load) {
        publicPlans = { value, until: now + PUBLIC_PLANS_CACHE_MS };
      }
      return value;
    })
    .finally(() => {
      if (publicPlansLoad === load) {
        publicPlansLoad = null;
      }
    });
  publicPlansLoad = load;
  return load;
}

// For the pricing page: the free plan first, then active tiers with at least
// one active price. Negotiated prices (for one account) are never listed.
async function loadPublicPlans(): Promise<PublicPlanResponse[]> {
  const listed = { active: true, forUserId: null };
  const rows = await cipseqPrisma.billingPlan.findMany({
    where: {
      OR: [
        { code: FREE_PLAN_CODE },
        { active: true, prices: { some: listed } },
      ],
    },
    orderBy: PLAN_ORDER,
    select: {
      id: true,
      code: true,
      name: true,
      description: true,
      accountType: true,
      ...PLAN_LIMIT_FIELDS,
      prices: {
        where: listed,
        orderBy: [{ period: 'asc' }, { createdAt: 'asc' }],
        select: {
          id: true,
          period: true,
          currency: true,
          amountMinor: true,
          collection: true,
        },
      },
    },
  });
  const free = rows.filter(({ code }) => code === FREE_PLAN_CODE);
  return [...free, ...rows.filter(({ code }) => code !== FREE_PLAN_CODE)].map(
    (row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description,
      accountType: row.accountType,
      limits: toLimits(row),
      prices:
        row.code === FREE_PLAN_CODE
          ? []
          : row.prices.map((price) => ({
              ...price,
              amountMinor: Number(price.amountMinor),
            })),
    }),
  );
}

export async function keyOwner(keyId: string) {
  // The guard has just checked the key, so it exists.
  const key = await adminKeyOwner(keyId);
  if (!key) {
    throw new NotFoundException();
  }
  return key;
}

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

export async function createPlan(
  keyId: string,
  dto: CreatePlanDto,
): Promise<AdminPlanResponse> {
  const key = await keyOwner(keyId);
  let id: string;
  try {
    ({ id } = await cipseqPrisma.$transaction(async (tx) => {
      const row = await tx.billingPlan.create({
        data: {
          code: dto.code,
          name: dto.name,
          description: dto.description ?? null,
          maxProjects: dto.maxProjects,
          maxGroupsPerProject: dto.maxGroupsPerProject,
          maxPeoplePerGroup: dto.maxPeoplePerGroup,
          maxDevices: dto.maxDevices,
          maxEncryptionsPerMonth: dto.maxEncryptionsPerMonth,
          maxDecryptionsPerMonth: dto.maxDecryptionsPerMonth,
          accountType: dto.accountType ?? 'INDIVIDUAL',
          sortOrder: dto.sortOrder ?? 0,
        },
        select: { id: true },
      });
      await auditEvent(
        key.createdByUserId,
        'billing.plan_created',
        null,
        { planId: row.id, code: dto.code, keyId, keyName: key.name },
        tx,
      );
      return row;
    }));
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ConflictException(
        `A plan with code ${dto.code} already exists`,
      );
    }
    throw error;
  }
  clearPublicPlansCache();
  logger.log(`Plan ${id} created with admin key ${keyId}`);
  notifyMasters(
    [`The tier "${dto.name}" (${dto.code}) was created.`],
    key.name,
  );
  return adminPlan(id);
}

const UPDATABLE = [
  'name',
  'description',
  'maxProjects',
  'maxGroupsPerProject',
  'maxPeoplePerGroup',
  'maxDevices',
  'maxEncryptionsPerMonth',
  'maxDecryptionsPerMonth',
  'active',
  'sortOrder',
] as const satisfies (keyof UpdatePlanDto)[];

export async function updatePlan(
  keyId: string,
  planId: string,
  dto: UpdatePlanDto,
): Promise<AdminPlanResponse> {
  const key = await keyOwner(keyId);
  const data = Object.fromEntries(
    UPDATABLE.filter((field) => dto[field] !== undefined).map((field) => [
      field,
      dto[field],
    ]),
  ) as Prisma.BillingPlanUpdateInput;
  const changed = Object.keys(data);
  if (changed.length === 0) {
    return adminPlan(planId);
  }
  if (dto.active === false) {
    const target = await cipseqPrisma.billingPlan.findUnique({
      where: { id: planId },
      select: { code: true },
    });
    if (target?.code === FREE_PLAN_CODE) {
      throw freePlanFixed(
        "can't be deactivated: it's the plan of everyone without a subscription",
      );
    }
  }
  const plan = await cipseqPrisma.$transaction(async (tx) => {
    const row = await tx.billingPlan
      .update({
        where: { id: planId },
        data,
        select: { id: true, code: true, name: true },
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        ) {
          throw new NotFoundException('No such plan');
        }
        throw error;
      });
    await auditEvent(
      key.createdByUserId,
      'billing.plan_updated',
      null,
      { planId, code: row.code, changed, keyId, keyName: key.name },
      tx,
    );
    return row;
  });
  // New limits apply to every subscriber at once.
  clearPaidPlanCache();
  clearPublicPlansCache();
  logger.log(`Plan ${planId} updated with admin key ${keyId}`);
  notifyMasters(
    [
      `The tier "${plan.name}" (${plan.code}) was changed: ${changed.join(', ')}.`,
    ],
    key.name,
  );
  return adminPlan(planId);
}

// An individual tier's price is paid by autopay: the provider's plan first,
// outside any transaction, then the row. If the row can't be written, the
// provider's plan is left unused; nobody can subscribe to it without a row
// here. A company tier's price is per seat, paid by the gateway's invoices,
// so it has no provider plan.
export async function createPrice(
  keyId: string,
  planId: string,
  period: BillingPeriod,
  amountMinor: number,
  forEmail?: string,
): Promise<AdminPlanResponse> {
  const key = await keyOwner(keyId);
  const plan = await cipseqPrisma.billingPlan.findUnique({
    where: { id: planId },
    select: {
      id: true,
      code: true,
      name: true,
      description: true,
      accountType: true,
    },
  });
  if (!plan) {
    throw new NotFoundException('No such plan');
  }
  if (plan.code === FREE_PLAN_CODE) {
    throw freePlanFixed("is free: it can't have a price");
  }
  const byInvoice = plan.accountType === 'COMPANY';
  let forUserId: string | null = null;
  if (forEmail !== undefined) {
    if (!byInvoice) {
      throw new BadRequestException(
        'Negotiated prices are for company tiers only',
      );
    }
    const account = await prisma.user.findUnique({
      where: { email: forEmail.toLowerCase() },
      select: { id: true },
    });
    if (!account) {
      throw new NotFoundException('No account with that email');
    }
    forUserId = account.id;
  }
  const provider = billingProvider();
  const amount = BigInt(amountMinor);
  const providerPlanId = byInvoice
    ? null
    : (
        await provider.createPlan({
          name: `${plan.name} (${PERIOD_WORDS[period]})`,
          description: plan.description,
          period,
          amountMinor: amount,
          currency: CURRENCY,
        })
      ).providerPlanId;
  const price = await cipseqPrisma.$transaction(async (tx) => {
    const row = await tx.billingPrice.create({
      data: {
        planId,
        period,
        currency: CURRENCY,
        amountMinor: amount,
        provider: provider.provider,
        collection: byInvoice ? 'INVOICE' : 'AUTOPAY',
        providerPlanId,
        forUserId,
      },
      select: { id: true },
    });
    await auditEvent(
      key.createdByUserId,
      'billing.price_created',
      null,
      { planId, code: plan.code, priceId: row.id, keyId, keyName: key.name },
      tx,
    );
    return row;
  });
  clearPublicPlansCache();
  logger.log(`Price ${price.id} created with admin key ${keyId}`);
  notifyMasters(
    [
      `A ${PERIOD_WORDS[period]} price of ${formatAmount(amount, CURRENCY)}${byInvoice ? ' per seat' : ''} was added to the tier "${plan.name}" (${plan.code})${forUserId ? ', negotiated for one company account' : ''}.`,
    ],
    key.name,
  );
  return adminPlan(planId);
}

// New subscribers can't choose it any more; existing subscriptions continue
// at that price until they end.
export async function deactivatePrice(
  keyId: string,
  priceId: string,
): Promise<AdminPlanResponse> {
  const key = await keyOwner(keyId);
  const price = await cipseqPrisma.billingPrice.findUnique({
    where: { id: priceId },
    select: {
      planId: true,
      active: true,
      period: true,
      amountMinor: true,
      currency: true,
      plan: { select: { code: true, name: true } },
    },
  });
  if (!price) {
    throw new NotFoundException('No such price');
  }
  if (!price.active) {
    return adminPlan(price.planId);
  }
  await cipseqPrisma.$transaction(async (tx) => {
    await tx.billingPrice.update({
      where: { id: priceId },
      data: { active: false },
    });
    await auditEvent(
      key.createdByUserId,
      'billing.price_deactivated',
      null,
      {
        planId: price.planId,
        code: price.plan.code,
        priceId,
        keyId,
        keyName: key.name,
      },
      tx,
    );
  });
  clearPublicPlansCache();
  logger.log(`Price ${priceId} deactivated with admin key ${keyId}`);
  notifyMasters(
    [
      `The ${PERIOD_WORDS[price.period]} price of ${formatAmount(price.amountMinor, price.currency)} of the tier "${price.plan.name}" (${price.plan.code}) is no longer offered. Existing subscribers keep it.`,
    ],
    key.name,
  );
  return adminPlan(price.planId);
}

// Every master account hears of every change, so a stolen admin key can't
// change prices unseen. Not awaited.
export function notifyMasters(changes: string[], keyName: string): void {
  const at = new Date();
  void (async () => {
    for (const master of await findMasterAccounts()) {
      mailer.send(
        billingChangeEmail(master, { changes, keyName, at }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about a billing change: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}
