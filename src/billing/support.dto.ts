import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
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
  ValidateIf,
} from 'class-validator';
import {
  BillingAlertKind,
  BillingAlertResolution,
  BillingCollection,
  RefundReason,
  RefundSource,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';
import { InvoiceResponse } from './billing.dto.js';

// The admin API's billing support routes (src/billing/support.ts,
// refunds.ts, alerts.ts): looking a customer or a payment up, re-syncing from
// Razorpay, alerts, and refunds.

const NOTE_MAX = 500;
// Razorpay ids: a prefix, an underscore, then letters and digits.
const PAYMENT_ID = /^pay_[A-Za-z0-9]{6,32}$/;
// ₹10 crore: above any plan's payment.
const REFUND_MAX_MINOR = 1_000_000_000;

export class CustomerQuery {
  @ApiPropertyOptional({
    format: 'email',
    description: 'The account to look up. Send this or `userId`',
  })
  @ValidateIf((query: CustomerQuery) => query.userId === undefined)
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ description: 'The Better Auth user id' })
  @IsOptional()
  @IsString()
  @Length(1, 64)
  userId?: string;
}

export class UserParams {
  @IsString()
  @Length(1, 64)
  userId!: string;
}

export class PaymentParams {
  @Matches(PAYMENT_ID, { message: 'paymentId must be a Razorpay payment id' })
  paymentId!: string;
}

export class AlertParams {
  @IsUUID()
  alertId!: string;
}

export class AlertListQuery {
  @ApiPropertyOptional({
    enum: ['open', 'all'],
    description: '`open` (default): not resolved yet',
  })
  @IsOptional()
  @IsIn(['open', 'all'])
  status?: 'open' | 'all';
}

export class ResolveAlertDto {
  @ApiProperty({
    enum: ['REACTIVATED', 'DISMISSED'],
    description:
      '`REACTIVATED`: the customer got what they paid for another way. `DISMISSED`: nothing to do. `REFUNDED` is set only by a refund with this `alertId`',
  })
  @IsIn(['REACTIVATED', 'DISMISSED'])
  resolution!: 'REACTIVATED' | 'DISMISSED';

  @ApiPropertyOptional({ maxLength: NOTE_MAX, description: 'Internal' })
  @IsOptional()
  @IsString()
  @Length(1, NOTE_MAX)
  note?: string;
}

export class CreateRefundDto {
  @ApiProperty({ example: 'pay_29QQoUBi66xm2f' })
  @Matches(PAYMENT_ID, { message: 'paymentId must be a Razorpay payment id' })
  paymentId!: string;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 100,
    description:
      'In paise. Left out: everything not refunded yet. Razorpay refunds at least ₹1',
  })
  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(REFUND_MAX_MINOR)
  amountMinor?: number;

  @ApiProperty({ enum: RefundReason })
  @IsEnum(RefundReason)
  reason!: RefundReason;

  @ApiPropertyOptional({
    maxLength: NOTE_MAX,
    description: 'Internal, never shown to the customer',
  })
  @IsOptional()
  @IsString()
  @Length(1, NOTE_MAX)
  note?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The alert this answers: resolved as `REFUNDED`',
  })
  @IsOptional()
  @IsUUID()
  alertId?: string;

  @ApiProperty({
    format: 'email',
    description: 'A master account, which approves the refund',
  })
  @IsEmail()
  approverEmail!: string;

  @ApiProperty({
    format: 'password',
    description: "That master account's password. Never stored or logged",
  })
  @IsString()
  @Length(1, 256)
  password!: string;
}

export class AlertResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    enum: BillingAlertKind,
    description:
      '`UNSERVED_PAYMENT`: money taken for nothing. `REFUND_FAILED`. `DISPUTE`: a chargeback',
  })
  kind!: BillingAlertKind;

  @ApiProperty({
    example: 'paid_after_end',
    description:
      '`paid_after_end`, `paid_after_cancel`, `charged_then_cancelled`, `refund_failed`, or `dispute_<status>`',
  })
  detail!: string;

  @ApiProperty({ type: String, nullable: true })
  userId!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  subscriptionId!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  invoiceId!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string | null;

  @ApiProperty({
    description:
      'What makes it unique: the payment, subscription, refund or dispute id',
  })
  subjectId!: string;

  @ApiProperty({ type: 'integer', nullable: true, description: 'In paise' })
  amountMinor!: number | null;

  @ApiProperty({ type: String, nullable: true })
  currency!: string | null;

  @ApiProperty({ enum: BillingAlertResolution, nullable: true })
  resolution!: BillingAlertResolution | null;

  @ApiProperty({ type: String, nullable: true })
  resolutionNote!: string | null;

  @ApiProperty({ type: Date, nullable: true })
  resolvedAt!: Date | null;

  @ApiProperty({ type: String, nullable: true })
  resolvedByUserId!: string | null;

  @ApiProperty()
  createdAt!: Date;
}

export class RefundResponse {
  @ApiProperty({
    format: 'uuid',
    description: "Also Razorpay's `receipt` for it",
  })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'rfnd_FP8QHiV938haTz' })
  providerRefundId!: string | null;

  @ApiProperty({ example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  invoiceId!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  subscriptionId!: string | null;

  @ApiProperty()
  userId!: string;

  @ApiProperty({ type: 'integer', description: 'In paise' })
  amountMinor!: number;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({
    example: 'pending',
    description:
      "`requested` (Razorpay's answer not known yet), `pending`, `processed` or `failed`",
  })
  status!: string;

  @ApiProperty({ enum: RefundReason })
  reason!: RefundReason;

  @ApiProperty({ type: String, nullable: true })
  note!: string | null;

  @ApiProperty({ enum: RefundSource })
  source!: RefundSource;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The master account that approved it',
  })
  requestedByUserId!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  alertId!: string | null;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({ type: Date, nullable: true })
  processedAt!: Date | null;
}

export class DisputeResponse {
  @ApiProperty({ example: 'disp_Esz7KAitoYM7PJ' })
  providerDisputeId!: string;

  @ApiProperty({ example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  invoiceId!: string | null;

  @ApiProperty({ type: 'integer', description: 'In paise' })
  amountMinor!: number;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({
    example: 'open',
    description: '`open`, `under_review`, `won`, `lost` or `closed`',
  })
  status!: string;

  @ApiProperty({ type: String, nullable: true })
  reasonCode!: string | null;

  @ApiProperty({ type: Date, nullable: true })
  respondBy!: Date | null;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;
}

export class PaymentEventResponse {
  @ApiProperty({ example: 'payment.failed' })
  type!: string;

  @ApiProperty({ type: String, nullable: true, example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'sub_00000000000001',
  })
  providerSubscriptionId!: string | null;

  @ApiProperty()
  receivedAt!: Date;
}

export class SupportSubscriptionResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: SubscriptionStatus })
  status!: SubscriptionStatus;

  @ApiProperty({ enum: BillingCollection })
  collection!: BillingCollection;

  @ApiProperty({ example: 'pro' })
  planCode!: string;

  @ApiProperty({ type: String, nullable: true, example: 'sub_00000000000001' })
  providerSubscriptionId!: string | null;

  @ApiProperty({ type: 'integer' })
  seats!: number;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodStart!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  currentPeriodEnd!: Date | null;

  @ApiProperty()
  cancelAtPeriodEnd!: boolean;

  @ApiProperty({ type: Date, nullable: true })
  endedAt!: Date | null;

  @ApiProperty()
  createdAt!: Date;
}

export class SupportInvoiceResponse extends InvoiceResponse {
  @ApiProperty({ example: 'inv_00000000000001' })
  providerInvoiceId!: string;

  @ApiProperty({ type: String, nullable: true, example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string | null;

  @ApiProperty()
  createdAt!: Date;
}

export class CustomerBillingResponse {
  @ApiProperty()
  userId!: string;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ type: String, nullable: true })
  name!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'COMPANY' })
  accountType!: string | null;

  @ApiProperty({ type: String, nullable: true })
  companyName!: string | null;

  @ApiProperty({
    type: [SupportSubscriptionResponse],
    description: 'Newest first, up to 20',
  })
  subscriptions!: SupportSubscriptionResponse[];

  @ApiProperty({
    type: [SupportInvoiceResponse],
    description: 'Newest first, up to 100',
  })
  invoices!: SupportInvoiceResponse[];

  @ApiProperty({ type: [RefundResponse] })
  refunds!: RefundResponse[];

  @ApiProperty({ type: [AlertResponse], description: 'Resolved ones too' })
  alerts!: AlertResponse[];

  @ApiProperty({ type: [DisputeResponse] })
  disputes!: DisputeResponse[];

  @ApiProperty({
    type: [PaymentEventResponse],
    description:
      "Razorpay's webhooks about this customer, newest first, up to 50",
  })
  paymentEvents!: PaymentEventResponse[];
}

export class ResyncResponse {
  @ApiProperty({
    type: 'integer',
    description: 'Invoices and subscriptions asked about',
  })
  checked!: number;

  @ApiProperty({
    type: 'integer',
    description:
      'How many were behind Razorpay, and are now up to date: a webhook was lost',
  })
  changed!: number;

  @ApiProperty({
    type: 'integer',
    description: "How many Razorpay couldn't answer about",
  })
  failed!: number;

  @ApiProperty({ type: CustomerBillingResponse })
  customer!: CustomerBillingResponse;
}

export class ProviderPaymentResponse {
  @ApiProperty({ example: 'pay_29QQoUBi66xm2f' })
  providerPaymentId!: string;

  @ApiProperty({
    example: 'captured',
    description:
      '`created`, `authorized` (returned by itself if never captured), `captured`, `refunded` or `failed` (any debit is reversed by the bank)',
  })
  status!: string;

  @ApiProperty()
  captured!: boolean;

  @ApiProperty({ type: 'integer', description: 'In paise' })
  amountMinor!: number;

  @ApiProperty({ type: 'integer', description: 'In paise' })
  refundedMinor!: number;

  @ApiProperty({ example: 'INR' })
  currency!: string;

  @ApiProperty({ type: String, nullable: true, example: 'upi' })
  method!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'order_00000000000001',
  })
  providerOrderId!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'inv_00000000000001' })
  providerInvoiceId!: string | null;

  @ApiProperty({ type: Date, nullable: true })
  createdAt!: Date | null;
}

export class PaymentLookupResponse {
  @ApiProperty({
    type: ProviderPaymentResponse,
    description: 'Read from Razorpay now. Never card, UPI or contact details',
  })
  payment!: ProviderPaymentResponse;

  @ApiProperty({
    description: 'Whether it paid something Cipherion issued',
  })
  ours!: boolean;

  @ApiProperty({ type: String, nullable: true })
  userId!: string | null;

  @ApiProperty({
    type: SupportInvoiceResponse,
    nullable: true,
    description: 'The invoice it paid, as stored',
  })
  invoice!: SupportInvoiceResponse | null;

  @ApiProperty({ type: [RefundResponse] })
  refunds!: RefundResponse[];

  @ApiProperty({ type: [DisputeResponse] })
  disputes!: DisputeResponse[];

  @ApiProperty({ type: [AlertResponse] })
  alerts!: AlertResponse[];

  @ApiProperty({
    description:
      'What to tell the customer, from the payment\'s state: such as "Captured and applied" or "Failed: the bank reverses any debit within 5–7 working days"',
  })
  summary!: string;
}
