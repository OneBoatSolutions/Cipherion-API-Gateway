import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';
import { DATA_KINDS, ITEM_HASH_PATTERN } from './operation-audit.js';

const OUTCOMES = ['PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'] as const;

// One item is opened a handful of times; this only bounds a pathological one.
export const ITEM_HISTORY_LIMIT = 500;

// In the body, not the URL, so the hash never lands in a URL log or a trace.
export class ItemHistoryDto {
  @ApiProperty({
    description:
      "The item's id, as the engine computes it from an encrypted token",
    pattern: ITEM_HASH_PATTERN.source,
    example: 'ih1.GsrWLAgyaOF6B9rk1TuEYFgw8ulLQvJ37QIgpKNmoJI',
  })
  @IsString()
  @Matches(ITEM_HASH_PATTERN)
  itemHash!: string;
}

// Everything but the timestamps marked as the gateway's is the device's claim.
export class ItemOperation {
  @ApiProperty({ example: '0b9f6c2e-4d1a-4c3b-9e8f-7a6b5c4d3e2f' })
  requestId!: string;

  @ApiProperty({ enum: ['ENCRYPT', 'DECRYPT'] })
  operation!: 'ENCRYPT' | 'DECRYPT';

  @ApiProperty({ description: 'Who asked, from their session' })
  userId!: string;

  @ApiProperty({ description: 'Which device, from its client certificate' })
  deviceId!: string;

  @ApiProperty({ type: 'integer', example: 7 })
  gdekVersion!: number;

  @ApiProperty({ enum: DATA_KINDS })
  dataKind!: (typeof DATA_KINDS)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Only for FILE',
    example: 'application/pdf',
  })
  mimeType!: string | null;

  @ApiProperty({
    type: 'integer',
    description: "The plaintext's size in bytes",
    example: 482113,
  })
  sizeBytes!: number;

  @ApiProperty({
    description: "When the device sent the request (the device's clock)",
    example: '2026-11-30T10:00:00.000Z',
  })
  requestedAt!: Date;

  @ApiProperty({
    description:
      "When the gateway delivered the envelope (the gateway's clock)",
    example: '2026-11-30T10:00:00.012Z',
  })
  receivedAt!: Date;

  @ApiProperty({
    enum: OUTCOMES,
    description:
      'PENDING until the engine reports the result, UNKNOWN if it has not 10 minutes after receivedAt',
  })
  outcome!: (typeof OUTCOMES)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The engine’s code when FAILED',
    example: 'auth_failed',
  })
  errorCode!: string | null;

  @ApiProperty({ type: 'integer', nullable: true, example: 41 })
  durationMs!: number | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: "When the operation ended (the device's clock)",
  })
  completedAt!: Date | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: "When the result reached the gateway (the gateway's clock)",
  })
  reportedAt!: Date | null;
}

// A device that asked for this item's group without being approved for it.
export class ItemRefusal {
  @ApiProperty({ enum: ['ENCRYPT', 'DECRYPT'] })
  operation!: 'ENCRYPT' | 'DECRYPT';

  @ApiProperty({ description: 'Who asked, from their session' })
  userId!: string;

  @ApiProperty({ description: 'Which device, from its client certificate' })
  deviceId!: string;

  @ApiProperty({ description: "When it was refused (the gateway's clock)" })
  refusedAt!: Date;
}

export class ItemHistoryResponse {
  @ApiProperty({
    type: [ItemOperation],
    description:
      'Oldest first: the encrypt, then every decrypt. A tampered copy of a token has its own hash.',
  })
  operations!: ItemOperation[];

  @ApiProperty({
    type: [ItemRefusal],
    description: `Oldest first: refused attempts to open this item in this group, from devices not approved for it. At most ${ITEM_HISTORY_LIMIT}`,
  })
  refusals!: ItemRefusal[];

  @ApiProperty({
    description: `True when the item has more than the ${ITEM_HISTORY_LIMIT} operations returned`,
  })
  truncated!: boolean;
}
