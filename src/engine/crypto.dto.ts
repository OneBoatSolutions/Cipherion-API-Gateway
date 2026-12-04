import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
  @ApiProperty({ format: 'uuid', description: 'The group whose key to use' })
  @IsUUID()
  groupId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    pattern: REQUEST_ID_PATTERN.source,
    description:
      "The engine's own id for this operation (operation audit). A UUID of any version, lowercase with hyphens. With it, `dataKind`, `sizeBytes` and `requestedAt` are required (and `itemHash` on decrypt); without it, none of the audit fields is allowed. Sending the same body again under it returns the same answer; another body or device under it gets `409`",
    example: '0193a5c2-7f1e-7c3a-9d2b-5e8f1a2b3c4d',
  })
  @ValidateIf(isSent)
  @IsString()
  @Matches(REQUEST_ID_PATTERN)
  requestId?: string;

  @ApiPropertyOptional({
    enum: DATA_KINDS,
    description: 'What is being protected. Required with `requestId`',
    example: 'TEXT',
  })
  @ValidateIf(isSent)
  @IsIn(DATA_KINDS)
  dataKind?: (typeof DATA_KINDS)[number];

  @ApiPropertyOptional({
    pattern: MIME_TYPE_PATTERN.source,
    maxLength: 127,
    description:
      "The file's media type, lowercase. Only with `dataKind: FILE`, and optional there",
    example: 'application/pdf',
  })
  @ValidateIf(isSent)
  @IsString()
  @Matches(MIME_TYPE_PATTERN)
  mimeType?: string;

  // The plaintext's size. No smaller cap: the engine's own limit will grow.
  @ApiPropertyOptional({
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: "The plaintext's size in bytes. Required with `requestId`",
    example: 2048,
  })
  @ValidateIf(isSent)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  sizeBytes?: number;

  @ApiPropertyOptional({
    format: 'date-time',
    pattern: TIMESTAMP_PATTERN.source,
    description:
      "When the operation was asked for, by the device's clock: UTC with milliseconds. Stored only. Required with `requestId`",
    example: '2026-11-30T10:00:00.000Z',
  })
  @ValidateIf(isSent)
  @IsDeviceTimestamp()
  requestedAt?: string;
}

export class DecryptEnvelopeDto extends EncryptEnvelopeDto {
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    description: 'The key version the item was encrypted with',
    example: 3,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  gdekVersion!: number;

  // Only on decrypt: an encrypt's comes with its result.
  @ApiPropertyOptional({
    pattern: ITEM_HASH_PATTERN.source,
    description:
      'Identifies the encrypted item: `ih1.` or `ihf1.` plus 43 base64url characters (SHA-256 of its IV, tag and ciphertext). Required with `requestId`',
    example: 'ih1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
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
  @ApiProperty({ enum: RESULT_STATUSES, example: 'SUCCEEDED' })
  @IsIn(RESULT_STATUSES)
  status!: (typeof RESULT_STATUSES)[number];

  // One of the engine's fixed codes, never a description: on purpose the engine
  // never says more precisely why a key failed to open.
  @ApiPropertyOptional({
    pattern: ERROR_CODE_PATTERN.source,
    description:
      "One of the engine's fixed codes. Required with `FAILED`, not allowed with `SUCCEEDED`",
    example: 'unwrap_failed',
  })
  @ValidateIf(isSent)
  @IsString()
  @Matches(ERROR_CODE_PATTERN)
  errorCode?: string;

  @ApiPropertyOptional({
    pattern: ITEM_HASH_PATTERN.source,
    description:
      "The new item's hash, only for an encrypt that succeeded: `ih1.` or `ihf1.` plus 43 base64url characters",
    example: 'ih1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  @ValidateIf(isSent)
  @IsString()
  @Matches(ITEM_HASH_PATTERN)
  itemHash?: string;

  // From the start of the fetch to the end of the operation.
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: MAX_DURATION_MS,
    description: 'From the start of the fetch to the end of the operation',
    example: 42,
  })
  @IsInt()
  @Min(0)
  @Max(MAX_DURATION_MS)
  durationMs!: number;

  @ApiProperty({
    format: 'date-time',
    pattern: TIMESTAMP_PATTERN.source,
    description: "By the device's clock: UTC with milliseconds",
    example: '2026-11-30T10:00:00.042Z',
  })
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
