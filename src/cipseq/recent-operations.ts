import type { CryptoOperation } from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';

// A user's encryptions and decryptions since the start of the month, for
// showing only. Counting reads every one of them, so GET /workspace, which
// clients load often, may show a count up to CACHE_MS old. Never use the kept
// count for a limit check: usageRefusal() (plan-limits.ts) counts in the
// delivery's own transaction.

export type OperationCounts = Record<CryptoOperation, number>;

const CACHE_MS = 30_000;
export const OPERATION_CACHE_MAX = 50_000;

interface Entry {
  since: number;
  until: number;
  counts: Promise<OperationCounts>;
}

const cache = new Map<string, Entry>();

export async function countOperations(
  userId: string,
  since: Date,
): Promise<OperationCounts> {
  const rows = await cipseqPrisma.envelopeDelivery.groupBy({
    by: ['operation'],
    where: { userId, createdAt: { gte: since } },
    _count: { _all: true },
  });
  const counts: OperationCounts = { ENCRYPT: 0, DECRYPT: 0 };
  for (const { operation, _count } of rows) {
    counts[operation] = _count._all;
  }
  return counts;
}

// The promise is kept, not its result, so requests arriving together share one
// count. A failed count isn't kept. A new month starts a new count.
export function recentOperations(
  userId: string,
  since: Date,
  now = new Date(),
): Promise<OperationCounts> {
  const hit = cache.get(userId);
  if (hit && hit.since === since.getTime() && hit.until > now.getTime()) {
    return hit.counts;
  }
  if (!hit && cache.size >= OPERATION_CACHE_MAX) {
    cache.clear();
  }
  const entry: Entry = {
    since: since.getTime(),
    until: now.getTime() + CACHE_MS,
    counts: countOperations(userId, since),
  };
  cache.set(userId, entry);
  entry.counts.catch(() => {
    if (cache.get(userId) === entry) {
      cache.delete(userId);
    }
  });
  return entry.counts;
}

// Tests only.
export function clearRecentOperations(): void {
  cache.clear();
}
