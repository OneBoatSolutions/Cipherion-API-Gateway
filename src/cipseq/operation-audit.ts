import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type {
  CryptoDataKind,
  CryptoOperation,
  CryptoOutcome,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';

// The operation audit (GATEWAY_OPERATION_AUDIT.md). The engine names each
// encrypt or decrypt with its own requestId, sends what it protects with the
// envelope fetch, and reports the result afterwards, which updates the delivery
// row. Every value here is the device's claim: for dashboards and support, never
// for authorization or billing. None of it may reach an application log.

// A UUID in its canonical lowercase form, any version. Lowercase only, because
// Postgres stores a uuid in lowercase and the answer to a repeated fetch echoes
// the stored value.
export const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// SHA-256 of the token's IV, tag and ciphertext: identifies one encrypted item
// and reveals nothing about its content.
export const ITEM_HASH_PATTERN = /^(ih1|ihf1)\.[A-Za-z0-9_-]{43}$/;
export const MIME_TYPE_PATTERN =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
// Any value of this shape is accepted, so a new engine code needs no change here.
export const ERROR_CODE_PATTERN = /^[a-z_]{1,40}$/;
// Loose on purpose: a version format the engine changes must not break fetches.
export const ENGINE_VERSION_PATTERN = /^[0-9A-Za-z.+_-]{1,64}$/;
export const ENGINE_VERSION_HEADER = 'x-cipseq-engine-version';

export const DATA_KINDS = ['TEXT', 'FILE', 'STREAM'] as const;
export const RESULT_STATUSES = ['SUCCEEDED', 'FAILED'] as const;
export const MAX_DURATION_MS = 3_600_000;

// A result that hasn't arrived this long after the fetch is shown as UNKNOWN. No
// job changes the row, so a result that arrives later still replaces it.
export const RESULT_TIMEOUT_MS = 10 * 60 * 1000;

export type DisplayedOutcome = CryptoOutcome | 'UNKNOWN';

// What the engine sends with a fetch, after validation.
export interface OperationAudit {
  requestId: string;
  dataKind: CryptoDataKind;
  mimeType?: string;
  sizeBytes: number;
  // Decrypt only: the data token's.
  itemHash?: string;
  requestedAt: Date;
}

// What the engine reports afterwards, after validation.
export interface OperationResult {
  status: (typeof RESULT_STATUSES)[number];
  errorCode?: string;
  itemHash?: string;
  durationMs: number;
  completedAt: Date;
}

// Null for a row from an engine that sends no requestId: it never reports.
export function displayOutcome(
  row: { outcome: CryptoOutcome | null; createdAt: Date },
  now = new Date(),
): DisplayedOutcome | null {
  if (
    row.outcome === 'PENDING' &&
    now.getTime() - row.createdAt.getTime() > RESULT_TIMEOUT_MS
  ) {
    return 'UNKNOWN';
  }
  return row.outcome;
}

interface StoredFetch {
  operation: CryptoOperation;
  userId: string;
  deviceId: string;
  groupId: string;
  gdekVersion: number;
  dataKind: CryptoDataKind | null;
  mimeType: string | null;
  sizeBytes: bigint | null;
  itemHash: string | null;
  requestedAt: Date | null;
}

interface RepeatedFetch {
  operation: CryptoOperation;
  userId: string;
  deviceId: string;
  groupId: string;
  // Absent for encrypt, which used whatever version was current.
  gdekVersion?: number;
  audit: OperationAudit;
}

// The engine may send one fetch twice, for example after renewing its
// certificate. Only the same device sending the same body gets the same answer.
export function isSameFetch(row: StoredFetch, fetch: RepeatedFetch): boolean {
  const { audit } = fetch;
  return (
    row.operation === fetch.operation &&
    row.userId === fetch.userId &&
    row.deviceId === fetch.deviceId &&
    row.groupId === fetch.groupId &&
    (fetch.gdekVersion === undefined ||
      row.gdekVersion === fetch.gdekVersion) &&
    row.dataKind === audit.dataKind &&
    row.mimeType === (audit.mimeType ?? null) &&
    row.sizeBytes === BigInt(audit.sizeBytes) &&
    row.requestedAt?.getTime() === audit.requestedAt.getTime() &&
    // An encrypt's itemHash comes with its result, not its fetch.
    (fetch.operation === 'ENCRYPT' || row.itemHash === audit.itemHash)
  );
}

const RESULT_FIELDS = {
  deviceId: true,
  operation: true,
  outcome: true,
  errorCode: true,
  durationMs: true,
  completedAt: true,
  itemHash: true,
} as const;

interface StoredResult {
  outcome: CryptoOutcome | null;
  errorCode: string | null;
  durationMs: number | null;
  completedAt: Date | null;
  itemHash: string | null;
}

function isSameResult(
  row: StoredResult,
  result: OperationResult,
  operation: CryptoOperation,
): boolean {
  return (
    row.outcome === result.status &&
    row.errorCode === (result.errorCode ?? null) &&
    row.durationMs === result.durationMs &&
    row.completedAt?.getTime() === result.completedAt.getTime() &&
    // A decrypt's itemHash came with its fetch.
    (operation === 'DECRYPT' || row.itemHash === (result.itemHash ?? null))
  );
}

// itemHash depends on the operation, so it's checked only once the row is found:
// a 400 must not tell anyone that an id exists.
export function itemHashRefusal(
  operation: CryptoOperation,
  result: OperationResult,
): string | null {
  const wanted = operation === 'ENCRYPT' && result.status === 'SUCCEEDED';
  if (wanted && result.itemHash === undefined) {
    return 'itemHash is required for an encrypt that succeeded';
  }
  if (!wanted && result.itemHash !== undefined) {
    return operation === 'DECRYPT'
      ? 'itemHash came with the decrypt fetch and is not allowed here'
      : 'itemHash is allowed only for an encrypt that succeeded';
  }
  return null;
}

// The same shape as the global validation pipe's 400.
export const validationFailed = (property: string, message: string) =>
  new BadRequestException({
    message: 'Validation failed',
    errors: [{ property, constraints: [message] }],
  });

// Stores the engine's result on its delivery row. Not under the device lock: it
// changes no device or certificate, and the conditional update can't overwrite a
// result that's already there.
export async function recordOperationResult(
  deviceId: string,
  requestId: string,
  result: OperationResult,
  now = new Date(),
): Promise<void> {
  const row = await cipseqPrisma.envelopeDelivery.findUnique({
    where: { requestId },
    select: RESULT_FIELDS,
  });
  // Another device's id and an unknown one get the same answer. A refused fetch
  // wrote no row, and an old engine's row (outcome null) expects no result.
  if (!row || row.deviceId !== deviceId || row.outcome === null) {
    throw new NotFoundException();
  }
  const refusal = itemHashRefusal(row.operation, result);
  if (refusal) {
    throw validationFailed('itemHash', refusal);
  }

  if (row.outcome === 'PENDING') {
    const { count } = await cipseqPrisma.envelopeDelivery.updateMany({
      where: { requestId, deviceId, outcome: 'PENDING' },
      data: {
        outcome: result.status,
        errorCode: result.errorCode ?? null,
        durationMs: result.durationMs,
        completedAt: result.completedAt,
        reportedAt: now,
        ...(row.operation === 'ENCRYPT' && {
          itemHash: result.itemHash ?? null,
        }),
      },
    });
    if (count === 1) {
      return;
    }
  }

  // Already reported, perhaps by a retry that just won the race.
  const stored = await cipseqPrisma.envelopeDelivery.findUniqueOrThrow({
    where: { requestId },
    select: RESULT_FIELDS,
  });
  if (!isSameResult(stored, result, row.operation)) {
    throw new ConflictException(
      'A different result was already reported for this request.',
    );
  }
}
