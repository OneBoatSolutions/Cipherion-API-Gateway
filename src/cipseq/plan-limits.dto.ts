import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SubscriptionStatus } from '../generated/cipseq/enums.js';

// Users are never told master accounts exist: their own plan reads as
// `unlimited` (src/cipseq/plan-limits.ts, ownPlanLimits()), so these
// descriptions, shown in the API docs, don't name them either.
const NULL_FOR_MASTER = 'Null when unlimited';

export class PlanUsageResponse {
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: NULL_FOR_MASTER,
  })
  max!: number | null;

  @ApiProperty()
  used!: number;
}

export class MonthlyUsageResponse extends PlanUsageResponse {
  @ApiProperty({
    description: 'When the count goes back to 0: the 1st of next month, UTC',
    example: '2026-12-01T00:00:00.000Z',
  })
  resetsAt!: Date;
}

export class CurrentPlanResponse {
  @ApiProperty({
    description:
      '`free`, `unlimited` (no limits at all), or the code of the paid tier (`GET /billing/plans`)',
    example: 'free',
  })
  code!: string;

  @ApiProperty({ example: 'Free' })
  name!: string;

  @ApiProperty({
    enum: SubscriptionStatus,
    nullable: true,
    description:
      "The paid subscription's status: `PENDING` while a failed renewal is retried (the tier holds for 3 days after the period ends). Null on the free plan and on `unlimited`",
  })
  status!: SubscriptionStatus | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When the paid period ends. Null on the free plan',
  })
  currentPeriodEnd!: Date | null;

  @ApiProperty({
    description:
      'True once the user cancelled: the tier ends with the paid period, then the free plan applies',
  })
  cancelAtPeriodEnd!: boolean;
}

export class PlanLimitsResponse {
  @ApiPropertyOptional({
    description: 'Only on an account with no limits at all, where it is true',
  })
  master?: boolean;

  @ApiProperty({
    type: CurrentPlanResponse,
    description: "The plan whose limits apply: a paid tier's, or the free one",
  })
  plan!: CurrentPlanResponse;

  @ApiProperty({
    type: PlanUsageResponse,
    description: 'Projects you are admin of (deleted ones not counted)',
  })
  projects!: PlanUsageResponse;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: `Groups per project you are admin of. ${NULL_FOR_MASTER}`,
  })
  groupsPerProject!: number | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: `Members besides the project admin plus open invitations, per group of a project you are admin of. ${NULL_FOR_MASTER}`,
  })
  peoplePerGroup!: number | null;

  @ApiProperty({
    type: PlanUsageResponse,
    nullable: true,
    description:
      'Company plans only, otherwise null: the seats paid for (`max`) and held (`used`). A seat is held by you, each member of your live groups and each open invitation; one person in several groups holds one seat',
  })
  seats!: PlanUsageResponse | null;

  @ApiProperty({
    type: PlanUsageResponse,
    description: 'Active devices (revoked ones not counted)',
  })
  devices!: PlanUsageResponse;

  @ApiProperty({
    type: MonthlyUsageResponse,
    description:
      'Envelopes delivered to your devices for encryption this month',
  })
  encryptions!: MonthlyUsageResponse;

  @ApiProperty({
    type: MonthlyUsageResponse,
    description:
      'Envelopes delivered to your devices for decryption this month',
  })
  decryptions!: MonthlyUsageResponse;
}
