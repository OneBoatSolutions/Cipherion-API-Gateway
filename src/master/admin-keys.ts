import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { adminKeyEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import { masterEmails } from '../cipseq/plan-limits.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';

// Admin API keys, for the admin dashboard's /admin routes. They're created,
// listed and revoked only from the server, with `npm run admin-keys`
// (src/cli/admin-keys.ts), on behalf of a master account, never through a web
// route, so a leaked key or session can't make another key. A key is shown
// once: only its SHA-256 is stored, which is enough for 32 random bytes.
// Never log a key.

export const ADMIN_KEY_PREFIX = 'cip_admin_';
// The prefix and 43 base64url characters.
export const ADMIN_KEY_PATTERN = /^cip_admin_[A-Za-z0-9_-]{43}$/;
// Shown in lists, so a key can be told apart without revealing it.
const SHOWN_CHARACTERS = 16;
export const MAX_ACTIVE_ADMIN_KEYS = 10;
// lastUsedAt is written at most this often per key.
const LAST_USED_EVERY_MS = 60_000;

const logger = new Logger('AdminKeys');

export const hashAdminKey = (key: string): string =>
  createHash('sha256').update(key).digest('hex');

export const ADMIN_KEY_FIELDS = {
  id: true,
  name: true,
  keyPrefix: true,
  createdByUserId: true,
  createdAt: true,
  lastUsedAt: true,
  revokedAt: true,
  revokedByUserId: true,
} as const;

export async function createAdminKey(userId: string, name: string) {
  const key = `${ADMIN_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const created = await cipseqPrisma.$transaction(async (tx) => {
    // One at a time, so two creates can't both pass the count.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('adminApiKey'))`;
    const active = await tx.adminApiKey.count({ where: { revokedAt: null } });
    if (active >= MAX_ACTIVE_ADMIN_KEYS) {
      throw new ConflictException(
        `At most ${MAX_ACTIVE_ADMIN_KEYS} admin keys can be active. Revoke one first.`,
      );
    }
    const row = await tx.adminApiKey.create({
      data: {
        name,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, SHOWN_CHARACTERS),
        createdByUserId: userId,
      },
      select: ADMIN_KEY_FIELDS,
    });
    await auditEvent(
      userId,
      'admin_key.created',
      null,
      { keyId: row.id, name },
      tx,
    );
    return row;
  });
  await notifyMasters('created', userId, created.name, created.createdAt);
  return { ...created, key };
}

export function listAdminKeys() {
  return cipseqPrisma.adminApiKey.findMany({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: ADMIN_KEY_FIELDS,
  });
}

// Revoking a revoked key changes nothing and isn't an error.
export async function revokeAdminKey(userId: string, keyId: string) {
  const revokedAt = new Date();
  const revoked = await cipseqPrisma.$transaction(async (tx) => {
    const key = await tx.adminApiKey.findUnique({
      where: { id: keyId },
      select: { name: true, revokedAt: true },
    });
    if (!key) {
      throw new NotFoundException();
    }
    if (key.revokedAt) {
      return null;
    }
    const { count } = await tx.adminApiKey.updateMany({
      where: { id: keyId, revokedAt: null },
      data: { revokedAt, revokedByUserId: userId },
    });
    if (count === 0) {
      return null;
    }
    await auditEvent(
      userId,
      'admin_key.revoked',
      null,
      { keyId, name: key.name },
      tx,
    );
    return key.name;
  });
  if (revoked !== null) {
    await notifyMasters('revoked', userId, revoked, revokedAt);
  }
  return revoked !== null;
}

// The key's id when it's valid and not revoked, otherwise null.
export async function findAdminKey(key: string): Promise<string | null> {
  if (!ADMIN_KEY_PATTERN.test(key)) {
    return null;
  }
  const row = await cipseqPrisma.adminApiKey.findUnique({
    where: { keyHash: hashAdminKey(key) },
    select: { id: true, revokedAt: true, lastUsedAt: true },
  });
  if (!row || row.revokedAt) {
    return null;
  }
  const now = new Date();
  if (
    !row.lastUsedAt ||
    now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS
  ) {
    // Not awaited: a failed write never refuses a valid key.
    void cipseqPrisma.adminApiKey
      .update({ where: { id: row.id }, data: { lastUsedAt: now } })
      .catch((error: unknown) => {
        logger.warn(
          `Could not record an admin key's use: ${error instanceof Error ? error.name : 'unknown error'}`,
        );
      });
  }
  return row.id;
}

// The accounts in MASTER_EMAILS that exist, with a verified address: the ones
// told about admin keys and about what the keys publish.
export async function findMasterAccounts(): Promise<
  { id: string; name: string; email: string }[]
> {
  const emails = [...masterEmails()];
  if (emails.length === 0) {
    return [];
  }
  return prisma.user.findMany({
    where: {
      email: { in: emails, mode: 'insensitive' },
      emailVerified: true,
    },
    select: { id: true, name: true, email: true },
  });
}

// What a key's actions are attributed to in the audit trail: the master
// account that created it, and its name.
export function adminKeyOwner(
  keyId: string,
): Promise<{ name: string; createdByUserId: string } | null> {
  return cipseqPrisma.adminApiKey.findUnique({
    where: { id: keyId },
    select: { name: true, createdByUserId: true },
  });
}

// Every master account hears of every key created or revoked, so it's never
// done unseen. Waited for, so the command doesn't exit first; a failure is
// logged, never thrown: the key change has committed.
async function notifyMasters(
  action: 'created' | 'revoked',
  actorUserId: string,
  keyName: string,
  at: Date,
): Promise<void> {
  await (async () => {
    const [masters, actor] = await Promise.all([
      findMasterAccounts(),
      prisma.user.findUnique({
        where: { id: actorUserId },
        select: { name: true, email: true },
      }),
    ]);
    for (const master of masters) {
      mailer.send(
        adminKeyEmail(master, {
          action,
          keyName,
          actorName: actor?.name ?? 'A master account',
          actorEmail: actor?.email ?? null,
          at,
        }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about an admin key: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}
