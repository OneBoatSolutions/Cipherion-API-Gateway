import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  InternalServerErrorException,
  Post,
  Put,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiExcludeEndpoint,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { RateLimit } from '../lib/rate-limit.guard.js';
import {
  BillingDetailsDto,
  BillingDetailsResponse,
  BillingSummaryResponse,
  CheckoutResponse,
  InvoiceResponse,
  PublicPlanResponse,
  SubscribeDto,
  VerifyCheckoutDto,
} from './billing.dto.js';
import { listPublicPlans } from './plans.js';
import {
  billingSummary,
  cancelSubscription,
  handleWebhook,
  listInvoices,
  saveBillingDetails,
  subscribe,
  verifyCheckout,
} from './subscriptions.js';

const UNAVAILABLE =
  '`code: BILLING_UNAVAILABLE`: payments are not configured on this gateway. `code: BILLING_PROVIDER_ERROR`: Razorpay is unreachable';
const PROVIDER_REFUSED =
  '`code: BILLING_PROVIDER_ERROR`: Razorpay refused the request';

@ApiTags('billing')
@Controller('billing')
export class BillingController {
  @ApiOperation({
    summary: 'Paid tiers on offer, with their prices and limits',
    description:
      'No session needed, for the pricing page. Accounts without a live paid subscription are on the free plan, whose limits are in `GET /workspace` (`account.limits`).',
  })
  @ApiOkResponse({ type: [PublicPlanResponse] })
  @Public()
  @Get('plans')
  plans(): Promise<PublicPlanResponse[]> {
    return listPublicPlans();
  }

  // For Razorpay only, so not in the API docs. Signed with
  // RAZORPAY_WEBHOOK_SECRET over the raw body.
  @ApiExcludeEndpoint()
  @Public()
  @HttpCode(200)
  @Post('webhooks/razorpay')
  webhook(
    @Req() request: RawBodyRequest<FastifyRequest>,
  ): Promise<{ received: true }> {
    if (!request.rawBody) {
      // The app was created without rawBody: true.
      throw new InternalServerErrorException();
    }
    return handleWebhook(request.rawBody, request.headers);
  }
}

@ApiTags('billing')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@Controller('dashboard/billing')
export class DashboardBillingController {
  @ApiOperation({
    summary: 'Your plan, subscription and billing details',
  })
  @ApiOkResponse({ type: BillingSummaryResponse })
  @Header('Cache-Control', 'no-store')
  @Get()
  summary(@CurrentUser() user: AuthUser): Promise<BillingSummaryResponse> {
    return billingSummary(user);
  }

  @ApiOperation({
    summary: 'Set the billing state and GSTIN for invoices',
    description:
      'Needed before subscribing, and needs a phone number on the profile first (`PATCH /dashboard/profile`). The state is the place of supply on GST invoices; the GSTIN, for a company, lets it claim input tax credit. Can be changed later; it applies to the next invoice. Saving again also sends the current name, email and phone number to Razorpay.',
  })
  @ApiOkResponse({ type: BillingDetailsResponse })
  @ApiBadRequestResponse({
    description:
      "Not a GST state code, not a GSTIN, or the GSTIN's first two digits aren't the state code",
  })
  @ApiConflictResponse({
    description:
      '`code: PHONE_REQUIRED`: add a phone number with `PATCH /dashboard/profile` first',
  })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @Put('details')
  details(
    @CurrentUser() user: AuthUser,
    @Body() dto: BillingDetailsDto,
  ): Promise<BillingDetailsResponse> {
    return saveBillingDetails(user, dto);
  }

  @ApiOperation({
    summary: 'Start a subscription, then open Razorpay Checkout with it',
    description: [
      "Returns what Razorpay Checkout needs: open it with `key: keyId`, `subscription_id: providerSubscriptionId` and `prefill`, so Checkout doesn't ask for the phone number and email again. Don't pass `customer_id`: the subscription is already linked to the customer, and Razorpay refuses it on card payments.",
      "When Checkout's handler runs, send its three values to `POST /dashboard/billing/subscriptions/verify`.",
      'Calling this again before paying returns the same subscription for the same price, and replaces it for another.',
      'Nothing changes until the payment succeeds.',
    ].join(' '),
  })
  @ApiOkResponse({ type: CheckoutResponse })
  @ApiNotFoundResponse({ description: 'No such price on offer' })
  @ApiConflictResponse({
    description:
      '`code: ACCOUNT_TYPE_REQUIRED` (set it with `PUT /dashboard/account-type` first), `PHONE_REQUIRED` (`PATCH /dashboard/profile` first), `BILLING_DETAILS_REQUIRED` (`PUT /dashboard/billing/details` first), `SUBSCRIPTION_EXISTS` (one is already paid for), or `MASTER_ACCOUNT`',
  })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('subscriptions')
  subscribe(
    @CurrentUser() user: AuthUser,
    @Body() { priceId }: SubscribeDto,
  ): Promise<CheckoutResponse> {
    return subscribe(user, priceId);
  }

  @ApiOperation({
    summary: 'Confirm a payment from Razorpay Checkout',
    description:
      "Checks Razorpay's signature, then reads the subscription from Razorpay and applies its state, so the plan shows at once. Razorpay's webhook does the same on its own, so a lost call here changes nothing in the end.",
  })
  @ApiOkResponse({ type: BillingSummaryResponse })
  @ApiBadRequestResponse({ description: 'The signature does not match' })
  @ApiNotFoundResponse({ description: 'Not one of your subscriptions' })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('subscriptions/verify')
  verify(
    @CurrentUser() user: AuthUser,
    @Body() dto: VerifyCheckoutDto,
  ): Promise<BillingSummaryResponse> {
    return verifyCheckout(user, {
      paymentId: dto.razorpay_payment_id,
      subscriptionId: dto.razorpay_subscription_id,
      signature: dto.razorpay_signature,
    });
  }

  @ApiOperation({
    summary: 'Cancel at the end of the paid period',
    description:
      "It won't renew. The tier's limits apply until `currentPeriodEnd`, then the free plan's. Nothing is refunded or removed. Cancelling again answers `200`.",
  })
  @ApiOkResponse({ type: BillingSummaryResponse })
  @ApiNotFoundResponse({ description: 'No subscription to cancel' })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('cancel')
  cancel(@CurrentUser() user: AuthUser): Promise<BillingSummaryResponse> {
    return cancelSubscription(user);
  }

  @ApiOperation({
    summary: 'Your paid invoices, newest first',
    description:
      'Up to 100. `invoiceUrl` opens the GST invoice on Razorpay, which also emails it.',
  })
  @ApiOkResponse({ type: [InvoiceResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('invoices')
  invoices(@CurrentUser() user: AuthUser): Promise<InvoiceResponse[]> {
    return listInvoices(user.id);
  }
}
