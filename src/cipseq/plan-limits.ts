import { ForbiddenException } from '@nestjs/common';
import {
  FREE_PLAN_CODE,
  freePlan,
  type PaidPlan,
  paidPlanFor,
} from '../billing/paid-plan.js';
import { countSeatsUsed, seatHolders } from '../billing/seats.js';
import type { CryptoOperation } from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import { OPEN_INVITATION_STATUSES } from './invitations.dto.js';
import { countOperations, recentOperations } from './recent-operations.js';

// Free-plan limits and the master account. Every limit check goes through here:
// count, then write, in one transaction holding lockPlan(), so two requests in
// parallel can't both take the last slot. Existing data over a limit is kept;
// only new rows are refused.

export type PlanLimit =
  | 'projects'
  | 'groupsPerProject'
  | 'peoplePerGroup'
  | 'devices'
  | 'encryptionsPerMonth'
  | 'decryptionsPerMonth';

const NOUNS: Record<PlanLimit, [string, string]> = {
  projects: ['project', 'projects'],
  groupsPerProject: ['group per project', 'groups per project'],
  peoplePerGroup: [
    'person per group besides the admin',
    'people per group besides the admin',
  ],
  devices: ['device', 'devices'],
  encryptionsPerMonth: ['encryption a month', 'encryptions a month'],
  decryptionsPerMonth: ['decryption a month', 'decryptions a month'],
};

export const PLAN_LIMIT_REACHED = 'PLAN_LIMIT_REACHED';

// The limits a user has: a paid tier's while its subscription is live
// (src/billing/paid-plan.ts), otherwise the free plan's, which is a tier too,
// edited from the admin dashboard. Null means unlimited.
export interface EffectivePlan {
  code: string;
  name: string;
  max: (limit: PlanLimit) => number | null;
  // A company tier's paid seats; null: no seat limit.
  seats: number | null;
  paid: PaidPlan | null;
}

export { FREE_PLAN_CODE };
export const MASTER_PLAN_CODE = 'master';
// What a master account sees as its own plan. Responses to users never say
// "master": only masters get the `master` flag, and their plan reads as
// unlimited (ownPlanLimits(), ownPlan()), so nobody else can tell master
// accounts exist. Admin responses (profiles, the user list) keep `master`.
export const UNLIMITED_PLAN = { code: 'unlimited', name: 'Unlimited' } as const;

export async function effectivePlan(
  userId: string,
  now = new Date(),
): Promise<EffectivePlan> {
  const paid = await paidPlanFor(userId, now);
  if (paid) {
    return {
      code: paid.code,
      name: paid.name,
      max: (limit) => paid.limits[limit],
      seats: paid.seats ?? null,
      paid,
    };
  }
  const free = await freePlan(now);
  return {
    code: FREE_PLAN_CODE,
    name: free.name,
    max: (limit) => free.limits[limit],
    seats: null,
    paid: null,
  };
}

export function planLimitReached(
  limit: PlanLimit,
  extra: Record<string, unknown>,
  plan: EffectivePlan,
): ForbiddenException {
  const max = plan.max(limit) ?? 0;
  const [one, many] = NOUNS[limit];
  // "The free plan allows…", as before the free plan could be renamed.
  const label =
    plan.code === FREE_PLAN_CODE ? plan.name.toLowerCase() : plan.name;
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: PLAN_LIMIT_REACHED,
    limit,
    max,
    message: `The ${label} plan allows ${max} ${max === 1 ? one : many}`,
    ...extra,
  });
}

// Seats aren't a PlanLimit: the free plan has none, and their max is the
// company's own count, not the tier's.
export function seatLimitReached(plan: EffectivePlan): ForbiddenException {
  const max = plan.seats ?? 0;
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: PLAN_LIMIT_REACHED,
    limit: 'seats',
    max,
    message: `Every seat of the ${plan.name} plan is taken (${max}). Add seats in billing, or remove someone first`,
  });
}

function assertBelow(
  plan: EffectivePlan,
  limit: PlanLimit,
  used: number,
): void {
  const max = plan.max(limit);
  if (max !== null && used >= max) {
    throw planLimitReached(limit, {}, plan);
  }
}

// The master accounts' emails, lower-case: the masterAccount table, loaded
// into memory and refreshed by src/master/master-accounts.ts, so the check
// stays synchronous. Empty until loaded.
let masters: ReadonlySet<string> = new Set();

export function masterEmails(): ReadonlySet<string> {
  return masters;
}

export function setMasterEmails(emails: Iterable<string>): void {
  const next = new Set(
    [...emails].map((email) => email.trim().toLowerCase()).filter(Boolean),
  );
  const same =
    next.size === masters.size &&
    [...next].every((email) => masters.has(email));
  if (!same) {
    masters = next;
  }
}

// Only a verified address counts, so signing up with a master's email before
// its owner does grants nothing.
export function isMaster(user: {
  email: string;
  emailVerified: boolean;
}): boolean {
  return user.emailVerified && masterEmails().has(user.email.toLowerCase());
}

// Ids found to be masters, for the set they were found under (a new set
// starts over, so a removed master stops counting). Email changes are off, so
// a master's id can't move to another address. Anyone else is looked up again
// next time, in case they're added or verify later.
let cachedMasters: { set: ReadonlySet<string>; ids: Set<string> } | null = null;

export async function isMasterUserId(userId: string): Promise<boolean> {
  const set = masterEmails();
  if (set.size === 0) {
    return false;
  }
  if (cachedMasters?.set !== set) {
    cachedMasters = { set, ids: new Set() };
  }
  if (cachedMasters.ids.has(userId)) {
    return true;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  if (!user || !isMaster(user)) {
    return false;
  }
  cachedMasters.ids.add(userId);
  return true;
}

export function resetMasterCache(): void {
  cachedMasters = null;
}

type CipSeqClient = Pick<
  typeof cipseqPrisma,
  | '$executeRaw'
  | 'project'
  | 'group'
  | 'groupMember'
  | 'groupInvitation'
  | 'device'
  | 'envelopeDelivery'
>;

// Held until the transaction ends. $executeRaw, because it returns void.
export const lockPlan = (
  tx: Pick<typeof cipseqPrisma, '$executeRaw'>,
  scope: 'user' | 'project' | 'group' | 'usage' | 'seats',
  id: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan:${scope}:${id}`}::text, 0))`;

const countProjects = (client: CipSeqClient, userId: string) =>
  client.project.count({ where: { adminUserId: userId, archivedAt: null } });

const countGroups = (client: CipSeqClient, projectId: string) =>
  client.group.count({ where: { projectId, archivedAt: null } });

const countDevices = (client: CipSeqClient, userId: string, except?: string) =>
  client.device.count({
    where: {
      userId,
      status: 'ACTIVE',
      ...(except ? { id: { not: except } } : {}),
    },
  });

// Members other than the project admin (an acting admin counts) and open
// invitations. A cancelled, declined or rejected invitation frees its slot.
async function countPeople(
  client: CipSeqClient,
  groupId: string,
  exceptInvitationId?: string,
): Promise<number> {
  const [members, invitations] = await Promise.all([
    client.groupMember.count({
      where: { groupId, role: { not: 'ADMIN' } },
    }),
    client.groupInvitation.count({
      where: {
        groupId,
        status: { in: [...OPEN_INVITATION_STATUSES] },
        ...(exceptInvitationId ? { id: { not: exceptInvitationId } } : {}),
      },
    }),
  ]);
  return members + invitations;
}

// Each assert runs twice: once without `tx` before any KMS call or passphrase
// attempt, so a refusal costs nothing, and again inside the write's
// transaction, under the lock, where it decides.

// The caller's own plan.
export async function assertProjectAllowed(
  user: { id: string; email: string; emailVerified: boolean },
  tx?: CipSeqClient,
): Promise<void> {
  if (isMaster(user)) {
    return;
  }
  const plan = await effectivePlan(user.id);
  if (plan.max('projects') === null) {
    return;
  }
  if (tx) {
    await lockPlan(tx, 'user', user.id);
  }
  assertBelow(
    plan,
    'projects',
    await countProjects(tx ?? cipseqPrisma, user.id),
  );
}

// The project admin's plan, so the master's projects have no limits, even
// for their acting admins.
export async function assertGroupAllowed(
  project: { id: string; adminUserId: string },
  tx?: CipSeqClient,
): Promise<void> {
  if (await isMasterUserId(project.adminUserId)) {
    return;
  }
  const plan = await effectivePlan(project.adminUserId);
  if (plan.max('groupsPerProject') === null) {
    return;
  }
  if (tx) {
    await lockPlan(tx, 'project', project.id);
  }
  assertBelow(
    plan,
    'groupsPerProject',
    await countGroups(tx ?? cipseqPrisma, project.id),
  );
}

// For a new invitation, and again when one is accepted (pass its id, so it
// doesn't count against itself). Invitations sent before the limit existed are
// caught on accept. On a company tier the person also needs a seat, unless they
// hold one already (a member of another group, or invited before).
export async function assertPersonAllowed(
  groupId: string,
  adminUserId: string,
  person: { email: string; userId?: string | null },
  tx?: CipSeqClient,
  exceptInvitationId?: string,
): Promise<void> {
  if (await isMasterUserId(adminUserId)) {
    return;
  }
  const plan = await effectivePlan(adminUserId);
  if (plan.max('peoplePerGroup') !== null) {
    if (tx) {
      await lockPlan(tx, 'group', groupId);
    }
    assertBelow(
      plan,
      'peoplePerGroup',
      await countPeople(tx ?? cipseqPrisma, groupId, exceptInvitationId),
    );
  }
  if (plan.seats === null) {
    return;
  }
  // Always after the group lock, so the two are taken in one order.
  if (tx) {
    await lockPlan(tx, 'seats', adminUserId);
  }
  const holders = await seatHolders(tx ?? cipseqPrisma, adminUserId);
  if (
    holders.has(`e:${person.email.toLowerCase()}`) ||
    (person.userId && holders.has(`u:${person.userId}`))
  ) {
    return;
  }
  if (holders.size >= plan.seats) {
    throw seatLimitReached(plan);
  }
}

// Un-archiving brings a project's or group's people back, so on a company tier
// it mustn't take more seats than are paid for. Call inside the transaction,
// before the change; the returned check runs after it. Only a change that adds
// seat holders is refused, so a company already over its seats can still
// un-archive what adds nobody.
export async function seatCheckAround(
  adminUserId: string,
  tx: CipSeqClient,
): Promise<() => Promise<void>> {
  if (await isMasterUserId(adminUserId)) {
    return async () => undefined;
  }
  const plan = await effectivePlan(adminUserId);
  if (plan.seats === null) {
    return async () => undefined;
  }
  await lockPlan(tx, 'seats', adminUserId);
  const before = await countSeatsUsed(tx, adminUserId);
  return async () => {
    const after = await countSeatsUsed(tx, adminUserId);
    if (after > before && after > (plan.seats ?? 0)) {
      throw seatLimitReached(plan);
    }
  };
}

// Active devices only, so revoking one frees its slot. `deviceId` is left out
// of the count, so a retried registration still succeeds.
export async function assertDeviceAllowed(
  user: { id: string; email: string; emailVerified: boolean },
  deviceId: string,
  tx?: CipSeqClient,
): Promise<void> {
  if (isMaster(user)) {
    return;
  }
  const plan = await effectivePlan(user.id);
  if (plan.max('devices') === null) {
    return;
  }
  if (tx) {
    await lockPlan(tx, 'user', user.id);
  }
  assertBelow(
    plan,
    'devices',
    await countDevices(tx ?? cipseqPrisma, user.id, deviceId),
  );
}

export const monthStart = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
export const nextMonthStart = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

const OPERATION_LIMIT: Record<CryptoOperation, PlanLimit> = {
  ENCRYPT: 'encryptionsPerMonth',
  DECRYPT: 'decryptionsPerMonth',
};

// For the engine routes, which return refusals instead of throwing them. The
// quota is the user's own, wherever they encrypt. Counted from envelopeDelivery,
// like the metrics, per calendar month in UTC.
export async function usageRefusal(
  tx: CipSeqClient,
  userId: string,
  operation: CryptoOperation,
  now = new Date(),
): Promise<ForbiddenException | null> {
  const limit = OPERATION_LIMIT[operation];
  const plan = await effectivePlan(userId, now);
  const max = plan.max(limit);
  if (max === null) {
    return null;
  }
  await lockPlan(tx, 'usage', userId);
  const used = await tx.envelopeDelivery.count({
    where: { userId, operation, createdAt: { gte: monthStart(now) } },
  });
  return used >= max
    ? planLimitReached(
        limit,
        { resetsAt: nextMonthStart(now).toISOString() },
        plan,
      )
    : null;
}

export interface PlanUsage {
  max: number | null;
  used: number;
}

export interface MonthlyUsage extends PlanUsage {
  resetsAt: Date;
}

export interface CurrentPlan {
  code: string;
  name: string;
  // The paid subscription's, null on the free plan and for the master.
  status: PaidPlan['status'] | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

export interface PlanLimits {
  master: boolean;
  plan: CurrentPlan;
  // A company tier's seats; null without a seat limit.
  seats: PlanUsage | null;
  projects: PlanUsage;
  groupsPerProject: number | null;
  peoplePerGroup: number | null;
  devices: PlanUsage;
  encryptions: MonthlyUsage;
  decryptions: MonthlyUsage;
}

// What a user is told of their own plan, in GET /workspace and
// GET /dashboard/billing: `master` only for a master, whose plan reads as
// UNLIMITED_PLAN.
export type OwnPlanLimits = Omit<PlanLimits, 'master'> & { master?: true };

export function ownPlan<T extends { code: string; name: string }>(
  plan: T,
  master: boolean,
): T {
  return master ? { ...plan, ...UNLIMITED_PLAN } : plan;
}

export function ownPlanLimits({
  master,
  plan,
  ...limits
}: PlanLimits): OwnPlanLimits {
  return master
    ? { master: true, plan: ownPlan(plan, true), ...limits }
    : { plan, ...limits };
}

export interface PlanLimitsOptions {
  // The user's projects and devices, from a caller that loads them anyway,
  // instead of counting them again.
  loadUsed?: () => Promise<{ projects: number; devices: number }>;
  // This month's operations may be up to 30 seconds old (recent-operations.ts).
  recent?: boolean;
}

// The full picture, with `master`, for admin responses (src/master/
// user-profile.ts); a user's own view goes through ownPlanLimits(). The
// master sees what it uses, with every max null.
export async function planLimitsFor(
  user: { id: string; email: string; emailVerified: boolean },
  now = new Date(),
  { loadUsed, recent = false }: PlanLimitsOptions = {},
): Promise<PlanLimits> {
  const master = isMaster(user);
  const plan = master ? null : await effectivePlan(user.id, now);
  const max = (limit: PlanLimit) => (plan ? plan.max(limit) : null);
  const seatsMax = plan?.seats ?? null;
  const countUsed = async () => {
    const [projects, devices] = await Promise.all([
      countProjects(cipseqPrisma, user.id),
      countDevices(cipseqPrisma, user.id),
    ]);
    return { projects, devices };
  };
  const since = monthStart(now);
  const [{ projects, devices }, operations, seatsUsed] = await Promise.all([
    (loadUsed ?? countUsed)(),
    recent
      ? recentOperations(user.id, since, now)
      : countOperations(user.id, since),
    seatsMax === null ? null : countSeatsUsed(cipseqPrisma, user.id),
  ]);
  const resetsAt = nextMonthStart(now);
  return {
    master,
    plan: {
      code: plan?.code ?? MASTER_PLAN_CODE,
      name: plan?.name ?? 'Master',
      status: plan?.paid?.status ?? null,
      currentPeriodEnd: plan?.paid?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: plan?.paid?.cancelAtPeriodEnd ?? false,
    },
    seats: seatsMax === null ? null : { max: seatsMax, used: seatsUsed ?? 0 },
    projects: { max: max('projects'), used: projects },
    groupsPerProject: max('groupsPerProject'),
    peoplePerGroup: max('peoplePerGroup'),
    devices: { max: max('devices'), used: devices },
    encryptions: {
      max: max('encryptionsPerMonth'),
      used: operations.ENCRYPT,
      resetsAt,
    },
    decryptions: {
      max: max('decryptionsPerMonth'),
      used: operations.DECRYPT,
      resetsAt,
    },
  };
}
