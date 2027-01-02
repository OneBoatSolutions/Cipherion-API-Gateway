import { BadRequestException } from '@nestjs/common';
import { FREE_PLAN_CODE, freePlan, paidTiers } from '../billing/paid-plan.js';
import { isMaster, masterEmails } from '../cipseq/plan-limits.js';
import type { Prisma } from '../generated/prisma/client.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import {
  DEFAULT_USER_PAGE,
  type SortOrder,
  type UserListItem,
  type UserListQuery,
  type UserListResponse,
  type UserSort,
} from './user-list.dto.js';

// The users for the admin dashboard (GET /admin/users, admin key only), for
// infinite scroll: keyset pages over the auth database's user table, ordered
// by the sort column then the id, so a page never repeats or skips a row
// while users sign up. Each page then reads its users' plans, last sign-ins
// and counts in one query per part. Never the phone number.

export const MASTER_PLAN_CODE = 'master';

interface Cursor {
  s: UserSort;
  o: SortOrder;
  // The sort column's value: an ISO date for createdAt.
  v: string;
  id: string;
}

export const encodeCursor = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url');

export function decodeCursor(raw: string, sort: UserSort, order: SortOrder) {
  let cursor: Partial<Cursor>;
  try {
    cursor = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
  if (
    typeof cursor !== 'object' ||
    cursor === null ||
    typeof cursor.v !== 'string' ||
    typeof cursor.id !== 'string' ||
    (sort === 'createdAt' && Number.isNaN(Date.parse(cursor.v)))
  ) {
    throw new BadRequestException('Invalid cursor');
  }
  if (cursor.s !== sort || cursor.o !== order) {
    throw new BadRequestException(
      'The cursor is for another sort or order. Start again without it',
    );
  }
  return cursor as Cursor;
}

// Rows after the cursor, in the order of the list.
function afterCursor(cursor: Cursor): Prisma.UserWhereInput {
  const op = cursor.o === 'asc' ? 'gt' : 'lt';
  const value = cursor.s === 'createdAt' ? new Date(cursor.v) : cursor.v;
  return {
    OR: [
      { [cursor.s]: { [op]: value } },
      { [cursor.s]: value, id: { [op]: cursor.id } },
    ],
  };
}

// Masters are emails held in memory (src/master/master-accounts.ts); only a
// verified address counts.
function masterWhere(): Prisma.UserWhereInput | null {
  const emails = [...masterEmails()];
  return emails.length === 0
    ? null
    : { emailVerified: true, email: { in: emails, mode: 'insensitive' } };
}

async function planWhere(
  plan: string,
  now: Date,
): Promise<Prisma.UserWhereInput> {
  const masters = masterWhere();
  if (plan === MASTER_PLAN_CODE) {
    return masters ?? { id: { in: [] } };
  }
  const notMaster = masters ? [{ NOT: masters }] : [];
  const tiers = await paidTiers(now);
  if (plan === FREE_PLAN_CODE) {
    return { AND: [...notMaster, { id: { notIn: [...tiers.keys()] } }] };
  }
  const ids = [...tiers].filter(([, tier]) => tier.code === plan);
  return {
    AND: [...notMaster, { id: { in: ids.map(([userId]) => userId) } }],
  };
}

export async function filterWhere(
  query: UserListQuery,
  now: Date,
): Promise<Prisma.UserWhereInput> {
  const and: Prisma.UserWhereInput[] = [];
  const q = query.q?.trim();
  if (q) {
    // contains becomes LIKE, so its wildcards are matched as typed.
    const text = q.replace(/[\\%_]/g, '\\$&');
    and.push({
      OR: [
        { name: { contains: text, mode: 'insensitive' } },
        { email: { contains: text, mode: 'insensitive' } },
        { id: q },
      ],
    });
  }
  if (query.verified !== undefined) {
    and.push({ emailVerified: query.verified });
  }
  if (query.accountType === 'NONE') {
    and.push({ accountProfile: { is: null } });
  } else if (query.accountType) {
    and.push({ accountProfile: { is: { accountType: query.accountType } } });
  }
  if (query.plan) {
    and.push(await planWhere(query.plan, now));
  }
  return { AND: and };
}

const countBy = (rows: { key: string; count: number }[]) =>
  new Map(rows.map(({ key, count }) => [key, count]));

export async function listUsers(
  query: UserListQuery,
  now = new Date(),
): Promise<UserListResponse> {
  const sort = query.sort ?? 'createdAt';
  const order = query.order ?? (sort === 'createdAt' ? 'desc' : 'asc');
  const limit = query.limit ?? DEFAULT_USER_PAGE;
  const cursor = query.cursor
    ? decodeCursor(query.cursor, sort, order)
    : undefined;

  const where = await filterWhere(query, now);
  const [rows, total] = await Promise.all([
    prisma.user.findMany({
      where: cursor ? { AND: [where, afterCursor(cursor)] } : where,
      orderBy: [{ [sort]: order }, { id: order }],
      take: limit + 1,
      select: {
        id: true,
        name: true,
        email: true,
        emailVerified: true,
        createdAt: true,
        accountProfile: { select: { accountType: true, companyName: true } },
      },
    }),
    cursor ? null : prisma.user.count({ where }),
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({
          s: sort,
          o: order,
          v: sort === 'createdAt' ? last.createdAt.toISOString() : last[sort],
          id: last.id,
        })
      : null;

  const ids = page.map(({ id }) => id);
  const [tiers, free, sessions, projects, devices] =
    ids.length === 0
      ? [new Map(), null, [], [], []]
      : await Promise.all([
          paidTiers(now, ids),
          freePlan(now),
          prisma.session.groupBy({
            by: ['userId'],
            where: { userId: { in: ids } },
            _max: { createdAt: true },
          }),
          cipseqPrisma.project.groupBy({
            by: ['adminUserId'],
            where: { adminUserId: { in: ids }, deletedAt: null },
            _count: { _all: true },
          }),
          cipseqPrisma.device.groupBy({
            by: ['userId'],
            where: { userId: { in: ids }, deletedAt: null, status: 'ACTIVE' },
            _count: { _all: true },
          }),
        ]);
  const lastSignIn = new Map(
    sessions.map((row) => [row.userId, row._max.createdAt]),
  );
  const projectCounts = countBy(
    projects.map((row) => ({ key: row.adminUserId, count: row._count._all })),
  );
  const deviceCounts = countBy(
    devices.map((row) => ({ key: row.userId, count: row._count._all })),
  );

  const users: UserListItem[] = page.map((user) => {
    const master = isMaster(user);
    const plan = master
      ? { code: MASTER_PLAN_CODE, name: 'Master' }
      : (tiers.get(user.id) ?? {
          code: FREE_PLAN_CODE,
          name: free?.name ?? 'Free',
        });
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
      accountType: user.accountProfile?.accountType ?? null,
      companyName: user.accountProfile?.companyName ?? null,
      master,
      plan,
      lastSignInAt: lastSignIn.get(user.id) ?? null,
      projectsAdministered: projectCounts.get(user.id) ?? 0,
      devices: deviceCounts.get(user.id) ?? 0,
    };
  });
  return { users, nextCursor, total };
}
