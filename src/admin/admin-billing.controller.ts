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
  Req,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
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
import {
  createPlan,
  createPrice,
  deactivatePrice,
  listPlansForAdmin,
  updatePlan,
} from '../billing/plans.js';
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
}
