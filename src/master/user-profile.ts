import { NotFoundException } from '@nestjs/common';
import { type AlertView, listAlerts } from '../billing/alerts.js';
import {
  INVOICE_VIEW_FIELDS,
  type InvoiceView,
  toInvoiceView,
} from '../billing/company-billing.js';
import {
  isMaster,
  type PlanLimits,
  planLimitsFor,
} from '../cipseq/plan-limits.js';
import type {
  BillingCollection,
  DeviceOs,
  DeviceStatus,
  GroupRole,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';

// One user's profile for the admin dashboard, opened from the usage
// leaderboard: GET /admin/users/:userId (admin API key) and
// GET /master/users/:userId (master session). Who they are, their plan and
// usage, a billing summary, what they hold in CipSeq, and their activity.
// Names and ids only: never the phone number, keys, envelopes, passphrases or
// item hashes. Full billing detail is GET /admin/billing/customers.

const ACTIVITY_DAYS = 30;
const DAY_MS = 86_400_000;
// A profile is a summary; beyond this, lists are cut.
const LIST_MAX = 200;

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: Date;
  accountType: 'INDIVIDUAL' | 'COMPANY' | null;
  companyName: string | null;
  master: boolean;
  limits: PlanLimits;
  billing: {
    subscription: {
      id: string;
      status: SubscriptionStatus;
      collection: BillingCollection;
      planCode: string;
      planName: string;
      seats: number;
      nextSeats: number | null;
      currentPeriodStart: Date | null;
      currentPeriodEnd: Date | null;
      cancelAtPeriodEnd: boolean;
    } | null;
    unpaidInvoices: InvoiceView[];
    openAlerts: AlertView[];
  };
  cipseq: {
    projects: {
      id: string;
      name: string;
      admin: boolean;
      archived: boolean;
    }[];
    groups: {
      projectId: string;
      projectName: string;
      groupId: string;
      groupName: string;
      role: GroupRole;
      archived: boolean;
    }[];
    devices: {
      id: string;
      name: string | null;
      os: DeviceOs | null;
      status: DeviceStatus;
      createdAt: Date;
      revokedAt: Date | null;
    }[];
  };
  activity: {
    lastSignInAt: Date | null;
    lastOperationAt: Date | null;
    operationsLast30Days: number;
    termsAccepted: { version: string; acceptedAt: Date } | null;
  };
}

export async function userProfile(
  userId: string,
  now = new Date(),
): Promise<UserProfile> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      emailVerified: true,
      image: true,
      createdAt: true,
    },
  });
  if (!user) {
    throw new NotFoundException('No such user');
  }
  const since = new Date(now.getTime() - ACTIVITY_DAYS * DAY_MS);
  const [
    account,
    lastSession,
    terms,
    limits,
    subscription,
    unpaid,
    openAlerts,
    administered,
    memberships,
    devices,
    lastOperation,
    recentOperations,
  ] = await Promise.all([
    prisma.accountProfile.findUnique({
      where: { userId },
      select: { accountType: true, companyName: true },
    }),
    prisma.session.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.termsAcceptance.findFirst({
      where: { userId },
      orderBy: { acceptedAt: 'desc' },
      select: { acceptedAt: true, termsVersion: { select: { version: true } } },
    }),
    planLimitsFor(user, now),
    // The newest one that hasn't ended: live, being paid, or retrying.
    cipseqPrisma.subscription.findFirst({
      where: { userId, endedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        collection: true,
        seats: true,
        nextSeats: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        cancelAtPeriodEnd: true,
        price: { select: { plan: { select: { code: true, name: true } } } },
      },
    }),
    cipseqPrisma.billingInvoice.findMany({
      where: { userId, status: 'issued' },
      orderBy: { createdAt: 'desc' },
      take: LIST_MAX,
      select: INVOICE_VIEW_FIELDS,
    }),
    listAlerts('open', userId),
    cipseqPrisma.project.findMany({
      where: { adminUserId: userId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      take: LIST_MAX,
      select: { id: true, name: true, archivedAt: true },
    }),
    cipseqPrisma.groupMember.findMany({
      where: {
        userId,
        group: { deletedAt: null, project: { deletedAt: null } },
      },
      orderBy: { createdAt: 'asc' },
      take: LIST_MAX,
      select: {
        role: true,
        group: {
          select: {
            id: true,
            name: true,
            archivedAt: true,
            project: { select: { id: true, name: true, archivedAt: true } },
          },
        },
      },
    }),
    cipseqPrisma.device.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      take: LIST_MAX,
      select: {
        id: true,
        name: true,
        os: true,
        status: true,
        createdAt: true,
        revokedAt: true,
      },
    }),
    cipseqPrisma.envelopeDelivery.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    cipseqPrisma.envelopeDelivery.count({
      where: { userId, createdAt: { gte: since } },
    }),
  ]);

  // Projects they administer, then those they reach only through a group.
  const projects = new Map<string, UserProfile['cipseq']['projects'][number]>();
  for (const project of administered) {
    projects.set(project.id, {
      id: project.id,
      name: project.name,
      admin: true,
      archived: project.archivedAt !== null,
    });
  }
  for (const { group } of memberships) {
    if (!projects.has(group.project.id)) {
      projects.set(group.project.id, {
        id: group.project.id,
        name: group.project.name,
        admin: false,
        archived: group.project.archivedAt !== null,
      });
    }
  }

  return {
    ...user,
    accountType: account?.accountType ?? null,
    companyName: account?.companyName ?? null,
    master: isMaster(user),
    limits,
    billing: {
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            collection: subscription.collection,
            planCode: subscription.price.plan.code,
            planName: subscription.price.plan.name,
            seats: subscription.seats,
            nextSeats: subscription.nextSeats,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
          }
        : null,
      unpaidInvoices: unpaid.map(toInvoiceView),
      openAlerts,
    },
    cipseq: {
      projects: [...projects.values()],
      groups: memberships.map(({ role, group }) => ({
        projectId: group.project.id,
        projectName: group.project.name,
        groupId: group.id,
        groupName: group.name,
        role,
        archived:
          group.archivedAt !== null || group.project.archivedAt !== null,
      })),
      devices,
    },
    activity: {
      lastSignInAt: lastSession?.createdAt ?? null,
      lastOperationAt: lastOperation?.createdAt ?? null,
      operationsLast30Days: recentOperations,
      termsAccepted: terms
        ? { version: terms.termsVersion.version, acceptedAt: terms.acceptedAt }
        : null,
    },
  };
}
