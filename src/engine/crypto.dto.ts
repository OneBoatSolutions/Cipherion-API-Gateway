import { Type } from 'class-transformer';
import {
  buildMessage,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import type { CryptoOperation } from '../generated/cipseq/enums.js';
import { isSent } from '../cipseq/projects.dto.js';
import {
  DATA_KINDS,
  ERROR_CODE_PATTERN,
  ITEM_HASH_PATTERN,
  MAX_DURATION_MS,
  MIME_TYPE_PATTERN,
  type OperationAudit,
  type OperationResult,
  REQUEST_ID_PATTERN,
  RESULT_STATUSES,
  validationFailed,
} from '../cipseq/operation-audit.js';

// The device's clock, in UTC with milliseconds. Stored only: never used for
// ordering, the usage cap or timeouts.
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const isDeviceTimestamp = (value: unknown): value is string =>
  typeof value === 'string' &&
  TIMESTAMP_PATTERN.test(value) &&
  // Rejects dates that don't exist, such as 2026-02-30.
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;

const IsDeviceTimestamp = () =>
  ValidateBy({
    name: 'isDeviceTimestamp',
    validator: {
      validate: isDeviceTimestamp,
      defaultMessage: buildMessage(
        (each) =>
          `${each}$property must be a UTC time like 2026-11-30T10:00:00.000Z`,
      ),
    },
  });

// Each field is checked on its own here. Which fields go together is checked by
// operationAuditOf(), so today's bodies ({groupId}, {groupId, gdekVersion}) keep
// working while the engine's CIPSEQ_OPERATION_AUDIT setting is off.
export class EncryptEnvelopeDto {
  @IsUUID()
  groupId!: string;

  @ValidateIf(isSent)
  @IsString()
  @Matches(REQUEST_ID_PATTERN)
  requestId?: string;

  @ValidateIf(isSent)
  @IsIn(DATA_KINDS)
  dataKind?: (typeof DATA_KINDS)[number];

  @ValidateIf(isSent)
  @IsString()
  @Matches(MIME_TYPE_PATTERN)
  mimeType?: string;

  // The plaintext's size. No smaller cap: the engine's own limit will grow.
  @ValidateIf(isSent)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  sizeBytes?: number;

  @ValidateIf(isSent)
  @IsDeviceTimestamp()
  requestedAt?: string;
}

export class DecryptEnvelopeDto extends EncryptEnvelopeDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  gdekVersion!: number;

  // Only on decrypt: an encrypt's comes with its result.
  @ValidateIf(isSent)
  @IsString()
  @Matches(ITEM_HASH_PATTERN)
  itemHash?: string;
}

const AUDIT_FIELDS = [
  'dataKind',
  'mimeType',
  'sizeBytes',
  'requestedAt',
  'itemHash',
] as const;

// Today's body, with no requestId, has none of the new fields. A body with a
// requestId has all of the required ones.
export function operationAuditOf(
  body: EncryptEnvelopeDto & Partial<DecryptEnvelopeDto>,
  operation: CryptoOperation,
): OperationAudit | undefined {
  const { requestId, dataKind, mimeType, sizeBytes, requestedAt, itemHash } =
    body;
  if (requestId === undefined) {
    const extra = AUDIT_FIELDS.find((field) => body[field] !== undefined);
    if (extra) {
      throw validationFailed(extra, `${extra} is allowed only with requestId`);
    }
    return undefined;
  }
  if (dataKind === undefined) {
    throw validationFailed('dataKind', 'dataKind is required with requestId');
  }
  if (sizeBytes === undefined) {
    throw validationFailed('sizeBytes', 'sizeBytes is required with requestId');
  }
  if (requestedAt === undefined) {
    throw validationFailed(
      'requestedAt',
      'requestedAt is required with requestId',
    );
  }
  if (operation === 'DECRYPT' && itemHash === undefined) {
    throw validationFailed('itemHash', 'itemHash is required on a decrypt');
  }
  if (mimeType !== undefined && dataKind !== 'FILE') {
    throw validationFailed('mimeType', 'mimeType is allowed only with FILE');
  }
  return {
    requestId,
    dataKind,
    mimeType,
    sizeBytes,
    itemHash,
    requestedAt: new Date(requestedAt),
  };
}

export class OperationParams {
  @IsString()
  @Matches(REQUEST_ID_PATTERN)
  requestId!: string;
}

export class OperationResultDto {
  @IsIn(RESULT_STATUSES)
  status!: (typeof RESULT_STATUSES)[number];

  // One of the engine's fixed codes, never a description: on purpose the engine
  // never says more precisely why a key failed to open.
  @ValidateIf(isSent)
  @IsString()
  @Matches(ERROR_CODE_PATTERN)
  errorCode?: string;

  @ValidateIf(isSent)
  @IsString()
  @Matches(ITEM_HASH_PATTERN)
  itemHash?: string;

  // From the start of the fetch to the end of the operation.
  @IsInt()
  @Min(0)
  @Max(MAX_DURATION_MS)
  durationMs!: number;

  @IsDeviceTimestamp()
  completedAt!: string;
}

// The checks that need only the body. Whether itemHash fits is checked once the
// row is found (itemHashRefusal), so a 400 can't reveal that an id exists.
export function operationResultOf(body: OperationResultDto): OperationResult {
  const { status, errorCode, itemHash, durationMs, completedAt } = body;
  if (status === 'FAILED' && errorCode === undefined) {
    throw validationFailed('errorCode', 'errorCode is required with FAILED');
  }
  if (status === 'SUCCEEDED' && errorCode !== undefined) {
    throw validationFailed(
      'errorCode',
      'errorCode is allowed only with FAILED',
    );
  }
  if (status === 'FAILED' && itemHash !== undefined) {
    throw validationFailed(
      'itemHash',
      'itemHash is allowed only for an encrypt that succeeded',
    );
  }
  return {
    status,
    errorCode,
    itemHash,
    durationMs,
    completedAt: new Date(completedAt),
  };
}
