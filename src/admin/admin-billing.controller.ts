import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import {
  AdminPlanResponse,
  CompanySubscriptionParams,
  CompanySubscriptionResponse,
  CreateCompanySubscriptionDto,
  CreatePlanDto,
  CreatePriceDto,
  PlanParams,
  PriceParams,
  UpdateCompanySubscriptionDto,
  UpdatePlanDto,
} from '../billing/billing.dto.js';
import {
  createCompanySubscription,
  listCompanySubscriptions,
  updateCompanySubscription,
} from '../billing/company-admin.js';
import { listAlerts, resolveAlert } from '../billing/alerts.js';
import {
  createPlan,
  createPrice,
  deactivatePrice,
  keyOwner,
  listPlansForAdmin,
  updatePlan,
} from '../billing/plans.js';
import { createRefund, listRefunds } from '../billing/refunds.js';
import {
  customerBilling,
  lookupPayment,
  resyncCustomer,
} from '../billing/support.js';
import {
  AlertListQuery,
  AlertParams,
  AlertResponse,
  CreateRefundDto,
  CustomerBillingResponse,
  CustomerQuery,
  PaymentLookupResponse,
  PaymentParams,
  RefundResponse,
  ResolveAlertDto,
  ResyncResponse,
  UserParams,
} from '../billing/support.dto.js';
import { ADMIN_KEY_AUTH } from './admin-key-scheme.js';
import { AdminKeyOnly } from './admin-key.guard.js';

const RECORDED =
  'Audited under the master account that created the key, and emailed to every master account.';

// Paid tiers and their prices, from the admin dashboard. The free plan isn't
// here: its limits are the FREE_PLAN_MAX_* variables.
@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, a wrong or revoked key, or no such plan or price',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key',
})
@AdminKeyOnly()
@Controller('admin/billing')
export class AdminBillingController {
  @ApiOperation({
    summary: 'Create a paid tier',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'Every limit must be sent: a number, or `null` for unlimited. The tier is offered once it has a price (`POST /admin/billing/plans/{planId}/prices`).',
      RECORDED,
    ].join('\n'),
  })
  @ApiCreatedResponse({ type: AdminPlanResponse })
  @ApiBadRequestResponse({ description: 'A field is missing or invalid' })
  @ApiConflictResponse({ description: 'That `code` already exists' })
  @Post('plans')
  create(
    @Req() request: FastifyRequest,
    @Body() dto: CreatePlanDto,
  ): Promise<AdminPlanResponse> {
    return createPlan(request.adminKeyId!, dto);
  }

  @ApiOperation({
    summary: 'List every tier, with all its prices and subscriber counts',
    description: ADMIN_KEY_AUTH,
  })
  @ApiOkResponse({ type: [AdminPlanResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('plans')
  list(): Promise<AdminPlanResponse[]> {
    return listPlansForAdmin();
  }

  @ApiOperation({
    summary: "Change a tier's name, limits or availability",
    description: [
      ADMIN_KEY_AUTH,
      '',
      'Only the fields sent change. A new limit applies to every subscriber within 30 seconds; data already over it is kept, and only new items are refused. `active: false` stops offering the tier, and existing subscribers keep it. The `code` and prices never change here.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'planId', format: 'uuid' })
  @ApiOkResponse({ type: AdminPlanResponse })
  @ApiBadRequestResponse({ description: 'A field is invalid' })
  @Patch('plans/:planId')
  update(
    @Req() request: FastifyRequest,
    @Param() { planId }: PlanParams,
    @Body() dto: UpdatePlanDto,
  ): Promise<AdminPlanResponse> {
    return updatePlan(request.adminKeyId!, planId, dto);
  }

  @ApiOperation({
    summary: 'Add a monthly or yearly price to a tier',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'For an individual tier, creates the plan on Razorpay first (`collection: AUTOPAY`). For a company tier, the price is per seat and paid by invoice (`collection: INVOICE`), with nothing created on Razorpay; `forEmail` makes it a negotiated price, offered only to that account. A price is never changed: to change one, add the new price and deactivate the old one. Subscribers stay on the price they chose.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'planId', format: 'uuid' })
  @ApiCreatedResponse({ type: AdminPlanResponse })
  @ApiBadRequestResponse({
    description:
      'Not `MONTHLY` or `YEARLY`, the amount is out of range, or `forEmail` on an individual tier',
  })
  @ApiBadGatewayResponse({
    description: '`code: BILLING_PROVIDER_ERROR`: Razorpay refused it',
  })
  @ApiServiceUnavailableResponse({
    description:
      '`code: BILLING_UNAVAILABLE`: Razorpay is not configured, or `BILLING_PROVIDER_ERROR`: unreachable',
  })
  @Post('plans/:planId/prices')
  addPrice(
    @Req() request: FastifyRequest,
    @Param() { planId }: PlanParams,
    @Body() { period, amountMinor, forEmail }: CreatePriceDto,
  ): Promise<AdminPlanResponse> {
    return createPrice(
      request.adminKeyId!,
      planId,
      period,
      amountMinor,
      forEmail,
    );
  }

  @ApiOperation({
    summary: 'Stop offering a price',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'New subscribers can no longer choose it; existing subscriptions continue at that price. Answers `200` with the tier, also when it was already inactive.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'priceId', format: 'uuid' })
  @ApiOkResponse({ type: AdminPlanResponse })
  @HttpCode(200)
  @Delete('prices/:priceId')
  deactivate(
    @Req() request: FastifyRequest,
    @Param() { priceId }: PriceParams,
  ): Promise<AdminPlanResponse> {
    return deactivatePrice(request.adminKeyId!, priceId);
  }

  @ApiOperation({
    summary: 'Set up a company plan with negotiated terms',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'The same checks as the company subscribing itself: a `COMPANY` account with a phone number and billing details, an active company price (public, or negotiated with `forEmail`), and at least the seats in use. Issues the first invoice, which Razorpay emails. With `paymentTermsDays: 0` the plan starts when it is paid; otherwise it starts now and each invoice is due that many days after it is issued. An unpaid checkout the company started is replaced.',
      RECORDED,
    ].join('\n'),
  })
  @ApiCreatedResponse({ type: CompanySubscriptionResponse })
  @ApiBadRequestResponse({ description: 'A field is missing or invalid' })
  @ApiConflictResponse({
    description:
      '`code: ACCOUNT_TYPE_MISMATCH` (not a company account), `PHONE_REQUIRED`, `BILLING_DETAILS_REQUIRED`, `SEATS_IN_USE`, `SUBSCRIPTION_EXISTS` or `MASTER_ACCOUNT`',
  })
  @ApiBadGatewayResponse({
    description: '`code: BILLING_PROVIDER_ERROR`: Razorpay refused it',
  })
  @ApiServiceUnavailableResponse({
    description:
      '`code: BILLING_UNAVAILABLE`: Razorpay is not configured, or `BILLING_PROVIDER_ERROR`: unreachable',
  })
  @Post('company-subscriptions')
  createCompany(
    @Req() request: FastifyRequest,
    @Body() dto: CreateCompanySubscriptionDto,
  ): Promise<CompanySubscriptionResponse> {
    return createCompanySubscription(request.adminKeyId!, dto);
  }

  @ApiOperation({
    summary: 'List live company plans, with seats in use and unpaid invoices',
    description: `${ADMIN_KEY_AUTH}\n\nUp to 500, newest first.`,
  })
  @ApiOkResponse({ type: [CompanySubscriptionResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('company-subscriptions')
  listCompany(): Promise<CompanySubscriptionResponse[]> {
    return listCompanySubscriptions();
  }

  @ApiOperation({
    summary: "Change a company plan's seats or payment terms",
    description: [
      ADMIN_KEY_AUTH,
      '',
      'Only the fields sent change. Payment terms apply to invoices issued from now on, including one for a seat change in the same request. Seats follow the same rules as `POST /dashboard/billing/seats`: more seats issue a prorated invoice (added at once with payment terms, otherwise when paid); fewer seats apply from the next period.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'subscriptionId', format: 'uuid' })
  @ApiOkResponse({ type: CompanySubscriptionResponse })
  @ApiBadRequestResponse({ description: 'A field is invalid' })
  @ApiConflictResponse({
    description: '`code: SEAT_CHANGE_UNSUPPORTED` or `SEATS_IN_USE`',
  })
  @ApiBadGatewayResponse({
    description: '`code: BILLING_PROVIDER_ERROR`: Razorpay refused it',
  })
  @ApiServiceUnavailableResponse({
    description:
      '`code: BILLING_UNAVAILABLE`: Razorpay is not configured, or `BILLING_PROVIDER_ERROR`: unreachable',
  })
  @Patch('company-subscriptions/:subscriptionId')
  updateCompany(
    @Req() request: FastifyRequest,
    @Param() { subscriptionId }: CompanySubscriptionParams,
    @Body() dto: UpdateCompanySubscriptionDto,
  ): Promise<CompanySubscriptionResponse> {
    return updateCompanySubscription(request.adminKeyId!, subscriptionId, dto);
  }

  @ApiOperation({
    summary: "One customer's billing: subscriptions, invoices, refunds, alerts",
    description: [
      ADMIN_KEY_AUTH,
      '',
      'Look up by `email` or `userId`. For support: what was charged, what was applied, and what Razorpay told the gateway (`paymentEvents`, including failed payments).',
    ].join('\n'),
  })
  @ApiOkResponse({ type: CustomerBillingResponse })
  @ApiBadRequestResponse({ description: 'Neither `email` nor `userId`' })
  @Header('Cache-Control', 'no-store')
  @Get('customers')
  customer(@Query() query: CustomerQuery): Promise<CustomerBillingResponse> {
    return customerBilling(query);
  }

  @ApiOperation({
    summary: "Re-sync one customer's billing from Razorpay",
    description: [
      ADMIN_KEY_AUTH,
      '',
      "Asks Razorpay about the customer's open invoices and autopay subscriptions (with their charges), and applies what a lost webhook should have said, exactly as the webhook would. Never cancels or refunds anything. The hourly job does the same for everyone.",
    ].join('\n'),
  })
  @ApiParam({ name: 'userId' })
  @ApiOkResponse({ type: ResyncResponse })
  @ApiServiceUnavailableResponse({
    description: '`code: BILLING_UNAVAILABLE`: Razorpay is not configured',
  })
  @HttpCode(200)
  @Post('customers/:userId/resync')
  resync(@Param() { userId }: UserParams): Promise<ResyncResponse> {
    return resyncCustomer(userId);
  }

  @ApiOperation({
    summary: 'Look up a Razorpay payment: was the customer charged?',
    description: [
      ADMIN_KEY_AUTH,
      '',
      "Reads the payment from Razorpay now (never card, UPI or contact details), with the invoice it paid, its refunds, disputes and alerts, and a `summary` of what to tell the customer. A failed or uncaptured payment is returned by the bank or Razorpay by itself; a captured one that wasn't served needs a refund.",
    ].join('\n'),
  })
  @ApiParam({ name: 'paymentId', example: 'pay_29QQoUBi66xm2f' })
  @ApiOkResponse({ type: PaymentLookupResponse })
  @ApiBadGatewayResponse({
    description:
      '`code: BILLING_PROVIDER_ERROR`: Razorpay refused it (such as no payment with that id)',
  })
  @Header('Cache-Control', 'no-store')
  @Get('payments/:paymentId')
  payment(
    @Param() { paymentId }: PaymentParams,
  ): Promise<PaymentLookupResponse> {
    return lookupPayment(paymentId);
  }

  @ApiOperation({
    summary: 'List billing alerts',
    description: [
      ADMIN_KEY_AUTH,
      '',
      "Money a person must look at: `UNSERVED_PAYMENT` (paid for nothing: refund it), `REFUND_FAILED`, and `DISPUTE` (answer it on Razorpay's dashboard, and don't refund as well). Each is emailed to every master account once. Newest first, up to 200.",
    ].join('\n'),
  })
  @ApiOkResponse({ type: [AlertResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('alerts')
  alerts(@Query() { status }: AlertListQuery): Promise<AlertResponse[]> {
    return listAlerts(status ?? 'open');
  }

  @ApiOperation({
    summary: 'Resolve a billing alert without a refund',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'For an alert handled another way. A refund with `alertId` resolves it as `REFUNDED` by itself. Answers `200` with the alert, also when it was already resolved.',
    ].join('\n'),
  })
  @ApiParam({ name: 'alertId', format: 'uuid' })
  @ApiOkResponse({ type: AlertResponse })
  @HttpCode(200)
  @Post('alerts/:alertId/resolve')
  async resolve(
    @Req() request: FastifyRequest,
    @Param() { alertId }: AlertParams,
    @Body() { resolution, note }: ResolveAlertDto,
  ): Promise<AlertResponse> {
    const key = await keyOwner(request.adminKeyId!);
    return resolveAlert(alertId, resolution, note ?? null, key.createdByUserId);
  }

  @ApiOperation({
    summary: 'Refund a payment',
    description: [
      ADMIN_KEY_AUTH,
      '',
      "Needs a master account's email and password in the body as well as the admin API key, so a key alone can't refund. Returns the money to the card, UPI or bank account that paid (5–7 working days); it can't be sent anywhere else. Refused for a payment that was never captured (the bank or Razorpay returns it by itself) or is disputed. Up to what hasn't been refunded yet. A refund never changes a plan.",
      '',
      "If Razorpay doesn't answer, it answers `503 REFUND_UNCONFIRMED` with the `refundId`: don't refund again; its webhook settles it. The customer and every master account are emailed once it is confirmed.",
      RECORDED,
    ].join('\n'),
  })
  @ApiCreatedResponse({ type: RefundResponse })
  @ApiBadRequestResponse({ description: 'A field is missing or invalid' })
  @ApiForbiddenResponse({
    description:
      'Wrong password, or the approver is not a master account (the same answer)',
  })
  @ApiConflictResponse({
    description:
      '`code: PAYMENT_NOT_CAPTURED`, `PAYMENT_DISPUTED` or `REFUND_EXCEEDS_PAYMENT` (with `remainingMinor`)',
  })
  @ApiTooManyRequestsResponse({
    description: 'Too many wrong passwords for that master account',
  })
  @ApiBadGatewayResponse({
    description: '`code: BILLING_PROVIDER_ERROR`: Razorpay refused it',
  })
  @ApiServiceUnavailableResponse({
    description:
      '`code: REFUND_UNCONFIRMED`: no answer from Razorpay, or `BILLING_UNAVAILABLE`',
  })
  @Post('refunds')
  refund(
    @Req() request: FastifyRequest,
    @Body() dto: CreateRefundDto,
  ): Promise<RefundResponse> {
    return createRefund(request.adminKeyId!, dto);
  }

  @ApiOperation({
    summary: 'List refunds',
    description: `${ADMIN_KEY_AUTH}\n\nThrough the gateway and on Razorpay's dashboard. Newest first, up to 200.`,
  })
  @ApiOkResponse({ type: [RefundResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('refunds')
  refunds(): Promise<RefundResponse[]> {
    return listRefunds();
  }
}
