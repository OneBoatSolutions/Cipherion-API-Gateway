import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';
import { InvoiceResponse } from '../billing/billing.dto.js';
import { AlertResponse } from '../billing/support.dto.js';
import { PlanLimitsResponse } from '../cipseq/plan-limits.dto.js';
import {
  BillingCollection,
  DeviceOs,
  DeviceStatus,
  GroupRole,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';

// GET /admin/users/:userId and GET /master/users/:userId (src/master/user-profile.ts).

export class UserIdParams {
  @IsString()
  @Length(1, 64)
  userId!: string;
}

class ProfileSubscriptionResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: SubscriptionStatus })
  status!: SubscriptionStatus;

  @ApiProperty({ enum: BillingCollection })
  collection!: BillingCollection;

  @ApiProperty({ example: 'pro' })
  planCode!: string;

  @ApiProperty({ example: 'Pro' })
  planName!: string;

  @ApiProperty({ type: 'integer' })
  seats!: number;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'Fewer seats chosen for the next period',
  })
  nextSeats!: number | null;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodStart!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodEnd!: Date | null;

  @ApiProperty()
  cancelAtPeriodEnd!: boolean;
}

class ProfileBillingResponse {
  @ApiProperty({
    type: ProfileSubscriptionResponse,
    nullable: true,
    description:
      'The newest subscription that has not ended (live, being paid, or retrying a renewal). Null on the free plan',
  })
  subscription!: ProfileSubscriptionResponse | null;

  @ApiProperty({
    type: [InvoiceResponse],
    description: 'Issued and not paid (company plans)',
  })
  unpaidInvoices!: InvoiceResponse[];

  @ApiProperty({ type: [AlertResponse], description: 'Not resolved yet' })
  openAlerts!: AlertResponse[];
}

class ProfileProjectResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    description:
      'True: the project admin. False: a member of one of its groups',
  })
  admin!: boolean;

  @ApiProperty()
  archived!: boolean;
}

class ProfileGroupResponse {
  @ApiProperty({ format: 'uuid' })
  projectId!: string;

  @ApiProperty()
  projectName!: string;

  @ApiProperty({ format: 'uuid' })
  groupId!: string;

  @ApiProperty()
  groupName!: string;

  @ApiProperty({ enum: GroupRole })
  role!: GroupRole;

  @ApiProperty({ description: 'The group or its project is archived' })
  archived!: boolean;
}

class ProfileDeviceResponse {
  @ApiProperty({ example: 'dvc_…' })
  id!: string;

  @ApiProperty({ type: String, nullable: true })
  name!: string | null;

  @ApiProperty({ enum: DeviceOs, nullable: true })
  os!: DeviceOs | null;

  @ApiProperty({ enum: DeviceStatus })
  status!: DeviceStatus;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({ type: Date, nullable: true })
  revokedAt!: Date | null;
}

class ProfileCipseqResponse {
  @ApiProperty({
    type: [ProfileProjectResponse],
    description:
      'Projects they administer, then those they reach through a group. Deleted ones are left out. Up to 200 each',
  })
  projects!: ProfileProjectResponse[];

  @ApiProperty({ type: [ProfileGroupResponse], description: 'Up to 200' })
  groups!: ProfileGroupResponse[];

  @ApiProperty({
    type: [ProfileDeviceResponse],
    description: 'Not deleted ones, active and revoked. Up to 200',
  })
  devices!: ProfileDeviceResponse[];
}

class TermsAcceptedResponse {
  @ApiProperty({ example: '2026-12' })
  version!: string;

  @ApiProperty()
  acceptedAt!: Date;
}

class ProfileActivityResponse {
  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When their newest session still stored began',
  })
  lastSignInAt!: Date | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'Their last encryption or decryption (an envelope delivered)',
  })
  lastOperationAt!: Date | null;

  @ApiProperty({ type: 'integer' })
  operationsLast30Days!: number;

  @ApiProperty({
    type: TermsAcceptedResponse,
    nullable: true,
    description: 'The newest version of the Terms and Conditions they accepted',
  })
  termsAccepted!: TermsAcceptedResponse | null;
}

export class UserProfileResponse {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ format: 'email' })
  email!: string;

  @ApiProperty()
  emailVerified!: boolean;

  @ApiProperty({ type: String, nullable: true })
  image!: string | null;

  @ApiProperty({ description: 'When they signed up' })
  createdAt!: Date;

  @ApiProperty({ enum: ['INDIVIDUAL', 'COMPANY'], nullable: true })
  accountType!: 'INDIVIDUAL' | 'COMPANY' | null;

  @ApiProperty({ type: String, nullable: true })
  companyName!: string | null;

  @ApiProperty({ description: 'A master account: no plan limits' })
  master!: boolean;

  @ApiProperty({
    type: PlanLimitsResponse,
    description:
      'Their plan, its limits and what they use now, as in their own GET /workspace',
  })
  limits!: PlanLimitsResponse;

  @ApiProperty({ type: ProfileBillingResponse })
  billing!: ProfileBillingResponse;

  @ApiProperty({ type: ProfileCipseqResponse })
  cipseq!: ProfileCipseqResponse;

  @ApiProperty({ type: ProfileActivityResponse })
  activity!: ProfileActivityResponse;
}

export const PROFILE_DESCRIPTION =
  'Opened from the usage leaderboard (`leaderboard[].userId`). Who they are, their plan and usage, a billing summary (full detail: `GET /admin/billing/customers`), their projects, groups and devices, and their activity. Never the phone number, keys or envelopes.';
