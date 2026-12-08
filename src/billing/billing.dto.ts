import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  NotEquals,
  ValidateIf,
} from 'class-validator';
import { CurrentPlanResponse } from '../cipseq/plan-limits.dto.js';
import {
  BillingPeriod,
  BillingProvider,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';

// GST state codes (place of supply). 25 was merged into 26 and 28 retired.
export const GST_STATE_CODES = [
  '01',
  '02',
  '03',
  '04',
  '05',
  '06',
  '07',
  '08',
  '09',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
  '17',
  '18',
  '19',
  '20',
  '21',
  '22',
  '23',
  '24',
  '26',
  '27',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
  '37',
  '38',
  '97',
] as const;

// 2-digit state code, PAN, entity number, Z, check character.
export const GSTIN_PATTERN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PLAN_CODE_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
export const RESERVED_PLAN_CODES = ['free', 'master'];
// ₹1 to ₹1,00,00,000, in paise.
export const PRICE_MIN_MINOR = 100;
export const PRICE_MAX_MINOR = 1_000_000_000;
const LIMIT_MAX = 1_000_000_000;

const LIMIT_DOC = {
  type: 'integer',
  nullable: true,
  minimum: 0,
} as const;

// Every limit, in requests and responses. Null means unlimited.
const LIMIT_DESCRIPTIONS = {
  maxProjects: 'Projects the user is admin of',
  maxGroupsPerProject: 'Groups per project the user is admin of',
  maxPeoplePerGroup:
    'Members besides the project admin plus open invitations, per group',
  maxDevices: 'Active devices',
  maxEncryptionsPerMonth: 'Encryptions a calendar month (UTC)',
  maxDecryptionsPerMonth: 'Decryptions a calendar month (UTC)',
};

// Required, with null for unlimited, so a forgotten field never means
// "unlimited" by accident.
const RequiredLimit =
  (description: string) => (target: object, key: string) => {
    ApiProperty({
      ...LIMIT_DOC,
      description: `${description}. Null: unlimited`,
    })(target, key);
    ValidateIf((dto: Record<string, unknown>) => dto[key] !== null)(
      target,
      key,
    );
    IsInt()(target, key);
    Min(0)(target, key);
    Max(LIMIT_MAX)(target, key);
  };

// Left out: unchanged. Null: unlimited.
const OptionalLimit =
  (description: string) => (target: object, key: string) => {
    ApiPropertyOptional({
      ...LIMIT_DOC,
      description: `${description}. Null: unlimited. Left out: unchanged`,
    })(target, key);
    ValidateIf(
      (dto: Record<string, unknown>) =>
        dto[key] !== null && dto[key] !== undefined,
    )(target, key);
    IsInt()(target, key);
    Min(0)(target, key);
    Max(LIMIT_MAX)(target, key);
  };

export class CreatePlanDto {
  @ApiProperty({
    description:
      'Unique, never changed: how the frontend recognises the tier. 2 to 32 lower-case letters, digits or `-`, starting with a letter. `free` and `master` are reserved',
    pattern: PLAN_CODE_PATTERN.source,
    example: 'pro',
  })
  @IsString()
  @Matches(PLAN_CODE_PATTERN)
  @NotEquals(RESERVED_PLAN_CODES[0])
  @NotEquals(RESERVED_PLAN_CODES[1])
  code!: string;

  @ApiProperty({ minLength: 1, maxLength: 50, example: 'Pro' })
  @IsString()
  @Length(1, 50)
  name!: string;

  @ApiPropertyOptional({ maxLength: 500, nullable: true })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  description?: string | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxProjects)
  maxProjects!: number | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxGroupsPerProject)
  maxGroupsPerProject!: number | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxPeoplePerGroup)
  maxPeoplePerGroup!: number | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxDevices)
  maxDevices!: number | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxEncryptionsPerMonth)
  maxEncryptionsPerMonth!: number | null;

  @RequiredLimit(LIMIT_DESCRIPTIONS.maxDecryptionsPerMonth)
  maxDecryptionsPerMonth!: number | null;

  @ApiPropertyOptional({
    type: 'integer',
    description: 'Lower first on the pricing page. Default 0',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sortOrder?: number;
}

export class UpdatePlanDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 50 })
  @IsOptional()
  @IsString()
  @Length(1, 50)
  name?: string;

  @ApiPropertyOptional({ maxLength: 500, nullable: true })
  @ValidateIf((dto: UpdatePlanDto) => dto.description !== null)
  @IsOptional()
  @IsString()
  @Length(0, 500)
  description?: string | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxProjects)
  maxProjects?: number | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxGroupsPerProject)
  maxGroupsPerProject?: number | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxPeoplePerGroup)
  maxPeoplePerGroup?: number | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxDevices)
  maxDevices?: number | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxEncryptionsPerMonth)
  maxEncryptionsPerMonth?: number | null;

  @OptionalLimit(LIMIT_DESCRIPTIONS.maxDecryptionsPerMonth)
  maxDecryptionsPerMonth?: number | null;

  @ApiPropertyOptional({
    description:
      'False stops offering the tier; existing subscribers keep it until their subscription ends',
  })
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ type: 'integer' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sortOrder?: number;
}

export class CreatePriceDto {
  @ApiProperty({ enum: BillingPeriod })
  @IsEnum(BillingPeriod)
  period!: BillingPeriod;

  @ApiProperty({
    type: 'integer',
    minimum: PRICE_MIN_MINOR,
    maximum: PRICE_MAX_MINOR,
    description:
      'In paise, GST included: 99900 is ₹999.00. Charged every period',
    example: 99900,
  })
  @IsInt()
  @Min(PRICE_MIN_MINOR)
  @Max(PRICE_MAX_MINOR)
  amountMinor!: number;
}

export class PlanParams {
  @IsUUID()
  planId!: string;
}

export class PriceParams {
  @IsUUID()
  priceId!: string;
}

export class BillingDetailsDto {
  @ApiPropertyOptional({
    nullable: true,
    pattern: GSTIN_PATTERN.source,
    description:
      "The company's GSTIN, for a GST invoice with input tax credit. Its first two digits must match `billingState`. Null or left out for none",
    example: '27AAPFU0939F1ZV',
  })
  @ValidateIf(
    (dto: BillingDetailsDto) => dto.gstin !== null && dto.gstin !== undefined,
  )
  @IsString()
  @Matches(GSTIN_PATTERN)
  gstin?: string | null;

  @ApiProperty({
    enum: GST_STATE_CODES,
    description:
      'GST state code of the billing address (place of supply), such as `27` for Maharashtra or `29` for Karnataka. `97`: other territory',
    example: '27',
  })
  @IsIn(GST_STATE_CODES)
  billingState!: string;
}

export class SubscribeDto {
  @ApiProperty({
    format: 'uuid',
    description: 'A price `id` from `GET /billing/plans`',
  })
  @IsUUID()
  priceId!: string;
}

// The three values Razorpay Checkout's handler receives, passed on unchanged.
export class VerifyCheckoutDto {
  @ApiProperty({ example: 'pay_29QQoUBi66xm2f' })
  @IsString()
  @Matches(/^pay_[A-Za-z0-9]{1,40}$/)
  razorpay_payment_id!: string;

  @ApiProperty({ example: 'sub_00000000000001' })
  @IsString()
  @Matches(/^sub_[A-Za-z0-9]{1,40}$/)
  razorpay_subscription_id!: string;

  @ApiProperty({ description: 'Hex HMAC-SHA256, 64 characters' })
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  razorpay_signature!: string;
}

export class PlanLimitValuesResponse {
  @ApiProperty({ ...LIMIT_DOC, description: LIMIT_DESCRIPTIONS.maxProjects })
  projects!: number | null;

  @ApiProperty({
    ...LIMIT_DOC,
    description: LIMIT_DESCRIPTIONS.maxGroupsPerProject,
  })
  groupsPerProject!: number | null;

  @ApiProperty({
    ...LIMIT_DOC,
    description: LIMIT_DESCRIPTIONS.maxPeoplePerGroup,
  })
  peoplePerGroup!: number | null;

  @ApiProperty({ ...LIMIT_DOC, description: LIMIT_DESCRIPTIONS.maxDevices })
  devices!: number | null;

  @ApiProperty({
    ...LIMIT_DOC,
    description: LIMIT_DESCRIPTIONS.maxEncryptionsPerMonth,
  })
  encryptionsPerMonth!: number | null;

  @ApiProperty({
    ...LIMIT_DOC,
    description: LIMIT_DESCRIPTIONS.maxDecryptionsPerMonth,
  })
  decryptionsPerMonth!: number | null;
}

export class PriceResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: BillingPeriod })
  period!: BillingPeriod;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({
    type: 'integer',
    description: 'In paise, GST included',
    example: 99900,
  })
  amountMinor!: number;
}

export class PublicPlanResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'pro' })
  code!: string;

  @ApiProperty({ example: 'Pro' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: PlanLimitValuesResponse })
  limits!: PlanLimitValuesResponse;

  @ApiProperty({ type: [PriceResponse], description: 'Active prices only' })
  prices!: PriceResponse[];
}

export class AdminPriceResponse extends PriceResponse {
  @ApiProperty({
    description: 'False: not offered to new subscribers',
  })
  active!: boolean;

  @ApiProperty({ example: 'plan_00000000000001' })
  providerPlanId!: string;

  @ApiProperty()
  createdAt!: Date;
}

export class AdminPlanResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'pro' })
  code!: string;

  @ApiProperty({ example: 'Pro' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: PlanLimitValuesResponse })
  limits!: PlanLimitValuesResponse;

  @ApiProperty()
  active!: boolean;

  @ApiProperty({ type: 'integer' })
  sortOrder!: number;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;

  @ApiProperty({ type: [AdminPriceResponse], description: 'Every price' })
  prices!: AdminPriceResponse[];

  @ApiProperty({
    type: 'integer',
    description: 'Subscriptions that are active, or pending a renewal',
  })
  activeSubscribers!: number;
}

export class BillingDetailsResponse {
  @ApiProperty({ type: String, nullable: true })
  gstin!: string | null;

  @ApiProperty({ example: '27' })
  billingState!: string;

  @ApiProperty()
  updatedAt!: Date;
}

export class SubscriptionResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: SubscriptionStatus })
  status!: SubscriptionStatus;

  @ApiProperty({ example: 'pro' })
  planCode!: string;

  @ApiProperty({ example: 'Pro' })
  planName!: string;

  @ApiProperty({ enum: BillingPeriod })
  period!: BillingPeriod;

  @ApiProperty({ type: 'integer', description: 'In paise, GST included' })
  amountMinor!: number;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodStart!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodEnd!: Date | null;

  @ApiProperty({
    description: 'True once cancelled: it ends with the paid period',
  })
  cancelAtPeriodEnd!: boolean;

  @ApiProperty({ type: Date, nullable: true })
  cancelledAt!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  endedAt!: Date | null;

  @ApiProperty()
  createdAt!: Date;
}

export class BillingSummaryResponse {
  @ApiProperty({
    description:
      "False when payments aren't configured on this gateway: hide the subscribe buttons",
  })
  available!: boolean;

  @ApiProperty({ type: CurrentPlanResponse })
  plan!: CurrentPlanResponse;

  @ApiProperty({
    type: SubscriptionResponse,
    nullable: true,
    description: 'The newest subscription, live or not. Null if none',
  })
  subscription!: SubscriptionResponse | null;

  @ApiProperty({
    type: BillingDetailsResponse,
    nullable: true,
    description: 'Null until `PUT /dashboard/billing/details`',
  })
  details!: BillingDetailsResponse | null;
}

export class CheckoutPrefillResponse {
  @ApiProperty({ example: 'Ada Lovelace' })
  name!: string;

  @ApiProperty({ example: 'ada@cipherion.com' })
  email!: string;

  @ApiProperty({
    description: "The profile's phone number, in international format",
    example: '+919876543210',
  })
  contact!: string;
}

export class CheckoutResponse {
  @ApiProperty({ format: 'uuid', description: "The gateway's subscription id" })
  subscriptionId!: string;

  @ApiProperty({ enum: BillingProvider })
  provider!: BillingProvider;

  @ApiProperty({
    description: 'Razorpay Checkout option `subscription_id`',
    example: 'sub_00000000000001',
  })
  providerSubscriptionId!: string;

  @ApiProperty({
    description: 'Razorpay Checkout option `key`: the public key id',
    example: 'rzp_test_1DP5mmOlF5G5ag',
  })
  keyId!: string;

  @ApiProperty({ example: 'Pro' })
  planName!: string;

  @ApiProperty({ enum: BillingPeriod })
  period!: BillingPeriod;

  @ApiProperty({ type: 'integer', description: 'In paise, GST included' })
  amountMinor!: number;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({
    type: CheckoutPrefillResponse,
    description:
      "Razorpay Checkout option `prefill`, so the customer isn't asked for them again",
  })
  prefill!: CheckoutPrefillResponse;
}

export class InvoiceResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  subscriptionId!: string;

  @ApiProperty({ type: 'integer', description: 'Paid, in paise' })
  amountMinor!: number;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'GST in it, in paise',
  })
  taxMinor!: number | null;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({ example: 'paid' })
  status!: string;

  @ApiProperty({ type: Date, nullable: true })
  periodStart!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  periodEnd!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "Razorpay's hosted invoice, to view or download",
  })
  invoiceUrl!: string | null;

  @ApiProperty({ type: Date, nullable: true })
  paidAt!: Date | null;
}
