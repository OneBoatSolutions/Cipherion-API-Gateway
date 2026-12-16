import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { masterAccountEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import {
  masterEmails,
  resetMasterCache,
  setMasterEmails,
} from '../cipseq/plan-limits.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { adminKeyOwner, findMasterAccounts } from './admin-keys.js';

// The master accounts, kept in the auth database's masterAccount table and
// added or removed from the admin dashboard with an admin API key. The check
// (isMaster() in src/cipseq/plan-limits.ts) is synchronous and called on many
// routes, so the emails are held in memory: loaded before Nest starts,
// refreshed every REFRESH_MS, and at once on the instance that changes them.
// Never log an email.

export const REFRESH_MS = 30_000;

const logger = new Logger('MasterAccounts');

let timer: NodeJS.Timeout | null = null;

// MASTER_EMAILS: a comma-separated list, used only to fill the table the
// first time it is empty. After that the table is the only source.
export function masterEmailsFromEnv(): string[] {
  return [
    ...new Set(
      (process.env.MASTER_EMAILS ?? '')
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export async function seedMasterAccounts(): Promise<void> {
  const emails = masterEmailsFromEnv();
  if (emails.length === 0 || (await prisma.masterAccount.count()) > 0) {
    return;
  }
  await prisma.masterAccount.createMany({
    data: emails.map((email) => ({ email })),
    skipDuplicates: true,
  });
}

export async function loadMasterAccounts(): Promise<void> {
  const rows = await prisma.masterAccount.findMany({ select: { email: true } });
  setMasterEmails(rows.map(({ email }) => email));
}

// Before Nest starts (src/main.ts): a failure here stops the gateway, because
// without the list every master would lose their access unnoticed.
export async function startMasterAccounts(): Promise<void> {
  await seedMasterAccounts();
  await loadMasterAccounts();
  timer ??= setInterval(() => {
    loadMasterAccounts().catch((error: unknown) => {
      // The last list stays in use.
      logger.warn(
        `Could not refresh the master accounts: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    });
  }, REFRESH_MS);
  timer.unref();
}

export function stopMasterAccounts(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export interface MasterAccountView {
  email: string;
  // The account with that email, if one exists.
  accountId: string | null;
  name: string | null;
  // Only a verified address is a master.
  verified: boolean;
  addedAt: Date;
  addedByUserId: string | null;
}

export async function listMasterAccounts(): Promise<MasterAccountView[]> {
  const rows = await prisma.masterAccount.findMany({
    orderBy: [{ addedAt: 'asc' }, { email: 'asc' }],
  });
  const users = rows.length
    ? await prisma.user.findMany({
        where: {
          email: { in: rows.map(({ email }) => email), mode: 'insensitive' },
        },
        select: { id: true, name: true, email: true, emailVerified: true },
      })
    : [];
  const byEmail = new Map(
    users.map((user) => [user.email.toLowerCase(), user]),
  );
  return rows.map((row) => {
    const user = byEmail.get(row.email);
    return {
      email: row.email,
      accountId: user?.id ?? null,
      name: user?.name ?? null,
      verified: user?.emailVerified ?? false,
      addedAt: row.addedAt,
      addedByUserId: row.addedByUserId,
    };
  });
}

async function owner(keyId: string) {
  // The guard has just checked the key, so it exists.
  const key = await adminKeyOwner(keyId);
  if (!key) {
    throw new NotFoundException();
  }
  return key;
}

export async function addMasterAccount(
  keyId: string,
  rawEmail: string,
): Promise<MasterAccountView> {
  const email = rawEmail.trim().toLowerCase();
  const key = await owner(keyId);
  const { count } = await prisma.masterAccount.createMany({
    data: [{ email, addedByUserId: key.createdByUserId }],
    skipDuplicates: true,
  });
  if (count === 0) {
    throw new ConflictException('That email is already a master account');
  }
  await afterChange('added', email, keyId, key);
  const view = (await listMasterAccounts()).find((row) => row.email === email);
  return view!;
}

export async function removeMasterAccount(
  keyId: string,
  rawEmail: string,
): Promise<void> {
  const email = rawEmail.trim().toLowerCase();
  const key = await owner(keyId);
  // Told before the list changes, so the removed account hears of it too.
  const recipients = await findMasterAccounts();
  const { count } = await prisma.masterAccount.deleteMany({ where: { email } });
  if (count === 0) {
    throw new NotFoundException('That email is not a master account');
  }
  await afterChange('removed', email, keyId, key, recipients);
}

// The auth database has committed; the audit row lives in CipSeq's
// (two databases, no shared transaction), so a failed write is logged, not
// thrown. This instance sees the change at once; the others within REFRESH_MS.
async function afterChange(
  action: 'added' | 'removed',
  email: string,
  keyId: string,
  key: { name: string; createdByUserId: string },
  recipients?: { id: string; name: string; email: string }[],
): Promise<void> {
  await loadMasterAccounts().catch(() => {
    // The timer catches up.
  });
  resetMasterCache();
  await auditEvent(key.createdByUserId, `master.${action}`, null, {
    email,
    keyId,
    keyName: key.name,
  }).catch((error: unknown) => {
    logger.error(
      `Could not audit a master account change with admin key ${keyId}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
  logger.log(`A master account was ${action} with admin key ${keyId}`);
  notify(action, email, key.name, recipients);
}

// Not awaited. Every master account hears of every change; an added account
// is a master from now on, so it's told too.
function notify(
  action: 'added' | 'removed',
  email: string,
  keyName: string,
  recipients?: { id: string; name: string; email: string }[],
): void {
  const at = new Date();
  void (async () => {
    for (const master of recipients ?? (await findMasterAccounts())) {
      mailer.send(
        masterAccountEmail(master, { action, email, keyName, at }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about a master account change: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}

// For tests: the in-memory list, without the database.
export function useMasterEmailsForTests(emails: string[]): void {
  setMasterEmails(emails);
  resetMasterCache();
}

export { masterEmails };
