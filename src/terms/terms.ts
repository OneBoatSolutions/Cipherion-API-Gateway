import { createHash } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { termsPublishedEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import { Prisma } from '../generated/prisma/client.js';
import { databaseUnavailableReason } from '../lib/database-pool.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { adminKeyOwner, findMasterAccounts } from '../master/admin-keys.js';

// The Terms and Conditions. Admin API keys publish versions; the newest one is
// current. Users who existed when it was published have TERMS_ACCEPTANCE_DAYS
// to accept it, with a notification in GET /workspace. After that, and from the
// start for anyone who signs up later, only sign-in, sign-out, the workspace
// and the terms routes work (assertTermsAccepted(), from the AuthGuard).

export const TERMS_ACCEPTANCE_DAYS = 30;
export const TERMS_NOT_ACCEPTED = 'TERMS_NOT_ACCEPTED';

// Mutable for the e2e tests only, like RATE_LIMITS: e2e files share one
// database and run at once, so test/setup-e2e.ts turns the checks off, and
// test/terms.e2e-spec.ts turns them on in its own process and shortens the
// period. Nothing in the gateway changes these.
export const TERMS_CHECKS = {
  enabled: true,
  acceptanceDays: TERMS_ACCEPTANCE_DAYS,
};
// The current version is read on every signed-in request, so it's kept this
// long per process. A newly published version reaches the other gateway
// instances within this time.
const CACHE_MS = 30_000;
const USER_AGENT_MAX = 512;
const DAY_MS = 86_400_000;

const logger = new Logger('Terms');

export interface CurrentTerms {
  id: string;
  version: string;
  publishedAt: Date;
}

let cached: { value: CurrentTerms | null; until: number } | undefined;

export function clearTermsCache(): void {
  cached = undefined;
}

const CURRENT_ORDER = [
  { publishedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.TermsVersionOrderByWithRelationInput[];

async function loadCurrentTerms(): Promise<CurrentTerms | null> {
  return prisma.termsVersion.findFirst({
    orderBy: CURRENT_ORDER,
    select: { id: true, version: true, publishedAt: true },
  });
}

// Null until the first version is published.
export async function currentTerms(
  now = Date.now(),
): Promise<CurrentTerms | null> {
  if (!TERMS_CHECKS.enabled) {
    return null;
  }
  if (cached && cached.until > now) {
    return cached.value;
  }
  const value = await loadCurrentTerms();
  cached = { value, until: now + CACHE_MS };
  return value;
}

// Someone who signed up after the version was published never agreed to any
// earlier one, so they get no grace period. createdAt can be a string when
// the session comes from the Redis cache.
export function acceptBy(
  terms: Pick<CurrentTerms, 'publishedAt'>,
  userCreatedAt: Date | string,
): Date {
  const created = new Date(userCreatedAt);
  if (created.getTime() > terms.publishedAt.getTime()) {
    return created;
  }
  return new Date(
    terms.publishedAt.getTime() + TERMS_CHECKS.acceptanceDays * DAY_MS,
  );
}

export interface TermsUser {
  id: string;
  createdAt: Date | string;
}

export interface TermsStatus {
  terms: CurrentTerms;
  acceptBy: Date;
}

// The current version when the user still has to accept it, otherwise null.
export async function pendingTerms(
  user: TermsUser,
): Promise<TermsStatus | null> {
  const terms = await currentTerms();
  if (!terms || (await hasAccepted(user.id, terms.id))) {
    return null;
  }
  return { terms, acceptBy: acceptBy(terms, user.createdAt) };
}

const hasAccepted = async (userId: string, termsVersionId: string) =>
  (await prisma.termsAcceptance.findUnique({
    where: { userId_termsVersionId: { userId, termsVersionId } },
    select: { userId: true },
  })) !== null;

export function termsNotAccepted(
  terms: CurrentTerms,
  deadline: Date,
): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: TERMS_NOT_ACCEPTED,
    termsVersionId: terms.id,
    version: terms.version,
    acceptBy: deadline.toISOString(),
    message: 'Accept the Terms and Conditions to continue',
  });
}

// Before the deadline nothing is read but the cached current version, so most
// requests cost no query. Fails closed: if the database can't say whether the
// user accepted, the request answers 503.
export async function assertTermsAccepted(
  user: TermsUser,
  now = new Date(),
): Promise<void> {
  let overdue: TermsStatus | null;
  try {
    overdue = await overdueTerms(user, now);
  } catch (error) {
    if (databaseUnavailableReason(error)) {
      // Answered 503 by DatabaseUnavailableFilter, with a throttled log line.
      throw error;
    }
    logger.error(
      `Could not check the terms for user ${user.id}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
    throw new ServiceUnavailableException(
      'Unavailable. Please try again shortly.',
    );
  }
  if (overdue) {
    throw termsNotAccepted(overdue.terms, overdue.acceptBy);
  }
}

async function overdueTerms(
  user: TermsUser,
  now: Date,
): Promise<TermsStatus | null> {
  const terms = await currentTerms(now.getTime());
  if (!terms) {
    return null;
  }
  const deadline = acceptBy(terms, user.createdAt);
  if (
    now.getTime() < deadline.getTime() ||
    (await hasAccepted(user.id, terms.id))
  ) {
    return null;
  }
  return { terms, acceptBy: deadline };
}

const sha256 = (content: string) =>
  createHash('sha256').update(content, 'utf8').digest('hex');

const VERSION_FIELDS = {
  id: true,
  version: true,
  content: true,
  contentSha256: true,
  publishedAt: true,
} as const;

// Always the database, not the cache: this is what the user reads and accepts.
export async function readCurrentTerms() {
  const terms = await prisma.termsVersion.findFirst({
    orderBy: CURRENT_ORDER,
    select: VERSION_FIELDS,
  });
  if (!terms) {
    throw new NotFoundException('No Terms and Conditions have been published');
  }
  return terms;
}

export async function acceptTerms(
  userId: string,
  termsVersionId: string,
  evidence: { ipAddress: string | null; userAgent: string | null },
) {
  const current = await loadCurrentTerms();
  if (!current) {
    throw new NotFoundException('No Terms and Conditions have been published');
  }
  if (current.id !== termsVersionId) {
    const known = await prisma.termsVersion.count({
      where: { id: termsVersionId },
    });
    if (known === 0) {
      throw new NotFoundException('No such version of the terms');
    }
    throw new ConflictException(
      'A newer version of the terms was published. Read it and accept that one',
    );
  }
  const data = {
    userId,
    termsVersionId,
    ipAddress: evidence.ipAddress,
    userAgent: evidence.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
  };
  // Accepting again keeps the first acceptance.
  const row = await prisma.termsAcceptance.upsert({
    where: { userId_termsVersionId: { userId, termsVersionId } },
    create: data,
    update: {},
    select: { acceptedAt: true },
  });
  return {
    termsVersionId,
    version: current.version,
    acceptedAt: row.acceptedAt,
  };
}

export async function publishTerms(
  keyId: string,
  version: string,
  content: string,
) {
  // The guard has just checked the key, so it exists.
  const key = await adminKeyOwner(keyId);
  if (!key) {
    throw new NotFoundException();
  }
  let row;
  try {
    row = await prisma.termsVersion.create({
      data: {
        version,
        content,
        contentSha256: sha256(content),
        publishedByKeyId: keyId,
      },
      select: { ...VERSION_FIELDS, publishedByKeyId: true },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new ConflictException(`Version ${version} already exists`);
    }
    throw error;
  }
  clearTermsCache();
  logger.log(`Terms version ${row.id} published with admin key ${keyId}`);
  await auditPublished(row, key.createdByUserId, keyId, key.name);
  notifyMasters(row, key.name);
  return { ...row, acceptedCount: 0 };
}

// The version is already committed in the auth database, and the audit trail
// is in the CipSeq database, so the two can't share a transaction. A failed
// audit write is logged and doesn't fail the request.
async function auditPublished(
  row: { id: string; version: string; contentSha256: string },
  userId: string,
  keyId: string,
  keyName: string,
): Promise<void> {
  try {
    await auditEvent(userId, 'terms.published', null, {
      termsVersionId: row.id,
      version: row.version,
      contentSha256: row.contentSha256,
      keyId,
      keyName,
    });
  } catch {
    logger.error(`Audit row not written for terms version ${row.id}`);
  }
}

// Every master account hears of every version, so a stolen admin key can't
// change the terms unseen. Not awaited.
function notifyMasters(
  row: { version: string; contentSha256: string; publishedAt: Date },
  keyName: string,
): void {
  void (async () => {
    for (const master of await findMasterAccounts()) {
      mailer.send(
        termsPublishedEmail(master, {
          version: row.version,
          contentSha256: row.contentSha256,
          keyName,
          at: row.publishedAt,
        }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about new terms: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}

const SUMMARY_FIELDS = {
  id: true,
  version: true,
  contentSha256: true,
  publishedAt: true,
  publishedByKeyId: true,
  _count: { select: { acceptances: true } },
} as const;

const toSummary = <T extends { _count: { acceptances: number } }>({
  _count,
  ...row
}: T) => ({ ...row, acceptedCount: _count.acceptances });

export async function listTerms() {
  const rows = await prisma.termsVersion.findMany({
    orderBy: CURRENT_ORDER,
    select: SUMMARY_FIELDS,
  });
  return rows.map(toSummary);
}

export async function findTerms(id: string) {
  const row = await prisma.termsVersion.findUnique({
    where: { id },
    select: { ...SUMMARY_FIELDS, content: true },
  });
  if (!row) {
    throw new NotFoundException('No such version of the terms');
  }
  return toSummary(row);
}
