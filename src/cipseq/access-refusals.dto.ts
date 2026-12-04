import { ApiProperty } from '@nestjs/swagger';
import { type DeviceOs, DEVICE_OS_VALUES } from './devices.dto.js';

export const ACCESS_REFUSAL_REASONS = [
  'NOT_APPROVED_FOR_GROUP',
  'DEVICE_REMOVED',
  'DEVICE_LOST',
] as const;
export type AccessRefusalReasonValue = (typeof ACCESS_REFUSAL_REASONS)[number];

// One page is enough for a dashboard; this only bounds a flood.
export const ACCESS_REFUSAL_LIST_LIMIT = 500;

const REASON_DESCRIPTION =
  'NOT_APPROVED_FOR_GROUP: a device asked for this group without being approved for it. DEVICE_REMOVED: a revoked or deleted device that was in this group was used again. DEVICE_LOST: the same, for a device its owner reported lost or stolen';

// Never the item's hash: it's a tracking id, shown only in item history.
export class AccessRefusalResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    enum: ACCESS_REFUSAL_REASONS,
    description: REASON_DESCRIPTION,
  })
  reason!: AccessRefusalReasonValue;

  @ApiProperty({
    description:
      'Who asked: the session user, or for a removed device, its owner',
  })
  userId!: string;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Null if the account no longer exists',
    example: 'Ada Lovelace',
  })
  userName!: string | null;

  @ApiProperty({ description: 'From its client certificate' })
  deviceId!: string;

  @ApiProperty({ type: 'string', nullable: true, example: 'Work laptop' })
  deviceName!: string | null;

  @ApiProperty({ enum: DEVICE_OS_VALUES, nullable: true, example: 'WINDOWS' })
  deviceOs!: DeviceOs | null;

  @ApiProperty({
    enum: ['ENCRYPT', 'DECRYPT'],
    nullable: true,
    description: 'Only for NOT_APPROVED_FOR_GROUP',
  })
  operation!: 'ENCRYPT' | 'DECRYPT' | null;

  @ApiProperty({ description: "When it was refused (the gateway's clock)" })
  createdAt!: Date;
}

export class AccessRefusalListResponse {
  @ApiProperty({ type: [AccessRefusalResponse], description: 'Newest first' })
  refusals!: AccessRefusalResponse[];

  @ApiProperty({
    description: `True when there are more than the ${ACCESS_REFUSAL_LIST_LIMIT} returned`,
  })
  truncated!: boolean;
}
