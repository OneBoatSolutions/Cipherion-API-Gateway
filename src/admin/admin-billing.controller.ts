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
  CreatePlanDto,
  CreatePriceDto,
  PlanParams,
  PriceParams,
  UpdatePlanDto,
} from '../billing/billing.dto.js';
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
      'Creates the plan on Razorpay first. A price is never changed: to change one, add the new price and deactivate the old one. Subscribers stay on the price they chose.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'planId', format: 'uuid' })
  @ApiCreatedResponse({ type: AdminPlanResponse })
  @ApiBadRequestResponse({
    description: 'Not `MONTHLY` or `YEARLY`, or the amount is out of range',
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
    @Body() { period, amountMinor }: CreatePriceDto,
  ): Promise<AdminPlanResponse> {
    return createPrice(request.adminKeyId!, planId, period, amountMinor);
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
}
