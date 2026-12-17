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
  ChangeSeatsDto,
  CheckoutResponse,
  InvoiceResponse,
  PublicPlanResponse,
  SeatChangeResponse,
  SubscribeDto,
  VerifyCheckoutDto,
  VerifyInvoicePaymentDto,
} from './billing.dto.js';
import { changeSeats } from './company-billing.js';
import { listPublicPlans } from './plans.js';
import {
  billingSummary,
  cancelSubscription,
  handleWebhook,
  listInvoices,
  saveBillingDetails,
  subscribe,
  verifyCheckout,
  verifyInvoicePayment,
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
      "Returns what Razorpay Checkout needs, with `prefill`, so Checkout doesn't ask for the phone number and email again. Don't pass `customer_id`: the customer is already linked, and Razorpay refuses it on card payments.",
      '**`collection: AUTOPAY`** (individual plans): open Checkout with `key: keyId` and `subscription_id: providerSubscriptionId`; when its handler runs, send its three values to `POST /dashboard/billing/subscriptions/verify`.',
      '**`collection: INVOICE`** (company plans, per seat, with `seats` in the body): the first invoice is issued for `seats` × the price. Open Checkout with `key: keyId` and `order_id: invoice.providerOrderId`; when its handler runs, send its three values to `POST /dashboard/billing/invoices/verify`. Razorpay also emails the invoice, and `invoice.invoiceUrl` pays it too. The period starts when it is paid.',
      'Calling this again before paying returns the same subscription for the same price and seats, and replaces it otherwise.',
      'Nothing changes until the payment succeeds.',
    ].join('\n\n'),
  })
  @ApiOkResponse({ type: CheckoutResponse })
  @ApiBadRequestResponse({
    description: 'A company plan without `seats`, or an invalid field',
  })
  @ApiNotFoundResponse({ description: 'No such price on offer' })
  @ApiConflictResponse({
    description:
      '`code: ACCOUNT_TYPE_REQUIRED` (set it with `PUT /dashboard/account-type` first), `ACCOUNT_TYPE_MISMATCH` (the plan is for the other account type), `PHONE_REQUIRED` (`PATCH /dashboard/profile` first), `BILLING_DETAILS_REQUIRED` (`PUT /dashboard/billing/details` first), `SEATS_IN_USE` (fewer seats than people already in your groups; `seatsUsed` says how many), `SUBSCRIPTION_EXISTS` (one is already paid for), or `NO_LIMITS` (the account has no limits and needs no plan)',
  })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('subscriptions')
  subscribe(
    @CurrentUser() user: AuthUser,
    @Body() { priceId, seats }: SubscribeDto,
  ): Promise<CheckoutResponse> {
    return subscribe(user, priceId, seats);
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
    summary: "Confirm a payment of an invoice's order from Razorpay Checkout",
    description:
      "For company plans. Checks Razorpay's signature, then reads the invoice from Razorpay and applies it: the first invoice starts the subscription, a period's invoice extends it, and a seats invoice adds the seats. Razorpay's webhook does the same on its own.",
  })
  @ApiOkResponse({ type: BillingSummaryResponse })
  @ApiBadRequestResponse({ description: 'The signature does not match' })
  @ApiNotFoundResponse({ description: 'Not one of your invoices' })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('invoices/verify')
  verifyInvoice(
    @CurrentUser() user: AuthUser,
    @Body() dto: VerifyInvoicePaymentDto,
  ): Promise<BillingSummaryResponse> {
    return verifyInvoicePayment(user, {
      paymentId: dto.razorpay_payment_id,
      orderId: dto.razorpay_order_id,
      signature: dto.razorpay_signature,
    });
  }

  @ApiOperation({
    summary: "Change a company plan's seats",
    description: [
      '**More seats:** an invoice for the added seats, for the days left in the period (today counts as a whole day), at least ₹1. Pay it in Checkout with `order_id: invoice.providerOrderId`, then `POST /dashboard/billing/invoices/verify`. The seats are added once it is paid. A newer request replaces an unpaid seats invoice.',
      '**Fewer seats:** from the next period (`nextSeats`), never refunded. At least the seats in use: remove people first.',
      '**The current number:** cancels a lower count chosen for the next period.',
      'A seat is held by you, by every member of your live groups, and by every open invitation; one person in several groups holds one seat.',
    ].join('\n\n'),
  })
  @ApiOkResponse({ type: SeatChangeResponse })
  @ApiNotFoundResponse({ description: 'No subscription' })
  @ApiConflictResponse({
    description:
      '`code: SEAT_CHANGE_UNSUPPORTED` (not a company plan, or not active and paid up yet), or `SEATS_IN_USE` (fewer than the seats in use; `seatsUsed` says how many)',
  })
  @ApiBadGatewayResponse({ description: PROVIDER_REFUSED })
  @ApiServiceUnavailableResponse({ description: UNAVAILABLE })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @RateLimit()
  @HttpCode(200)
  @Post('seats')
  async seats(
    @CurrentUser() user: AuthUser,
    @Body() { seats }: ChangeSeatsDto,
  ): Promise<SeatChangeResponse> {
    const invoice = await changeSeats(user.id, seats, {
      userId: user.id,
      source: 'user',
    });
    return {
      billing: await billingSummary(user),
      invoice,
    };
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
    summary: 'Your invoices, newest first',
    description:
      'Up to 100. `invoiceUrl` opens the GST invoice on Razorpay, which also emails it. On a company plan, an `issued` invoice is still to pay: open Checkout with `key` (from `GET /dashboard/billing`) and `order_id: providerOrderId`, or use `invoiceUrl`.',
  })
  @ApiOkResponse({ type: [InvoiceResponse] })
  @Header('Cache-Control', 'no-store')
  @Get('invoices')
  invoices(@CurrentUser() user: AuthUser): Promise<InvoiceResponse[]> {
    return listInvoices(user.id);
  }
}
