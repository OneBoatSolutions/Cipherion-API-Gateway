import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  BillingPeriod,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';
import type {
  BillingProviderClient,
  CheckoutProof,
  InvoiceLine,
  OrderPaymentProof,
  ProviderDispute,
  ProviderEvent,
  ProviderInvoice,
  ProviderPayment,
  ProviderRefund,
  ProviderSubscriptionState,
} from './billing-provider.js';

// Razorpay, for customers in India, over its REST API: fetch with Basic auth,
// a deadline, and no retries (a retried create could make a second
// subscription). Never logs the secrets, a request or a response body: only
// the HTTP status and Razorpay's error code.

const API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 10_000;

export const BILLING_UNAVAILABLE = 'BILLING_UNAVAILABLE';
export const BILLING_PROVIDER_ERROR = 'BILLING_PROVIDER_ERROR';

// Razorpay requires a number of billing cycles. Ten years either way; the
// subscription is cancelled long before in practice.
const TOTAL_COUNT: Record<BillingPeriod, number> = {
  MONTHLY: 120,
  YEARLY: 10,
};

const PERIOD: Record<BillingPeriod, 'monthly' | 'yearly'> = {
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
};

const STATUSES: Record<string, SubscriptionStatus> = {
  created: 'CREATED',
  authenticated: 'AUTHENTICATED',
  active: 'ACTIVE',
  pending: 'PENDING',
  halted: 'HALTED',
  paused: 'PAUSED',
  cancelled: 'CANCELLED',
  completed: 'COMPLETED',
  expired: 'EXPIRED',
};

const logger = new Logger('Razorpay');

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

// Null when billing isn't configured. Read on each call, like the plan limits.
export function razorpayConfig(): RazorpayConfig | null {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!keyId || !keySecret || !webhookSecret) {
    return null;
  }
  return { keyId, keySecret, webhookSecret };
}

export function billingUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    error: 'Service Unavailable',
    code: BILLING_UNAVAILABLE,
    message: 'Payments are not available yet',
  });
}

const providerError = () =>
  new BadGatewayException({
    statusCode: 502,
    error: 'Bad Gateway',
    code: BILLING_PROVIDER_ERROR,
    message: 'The payment provider refused the request. Please try again later',
  });

const providerDown = () =>
  new ServiceUnavailableException({
    statusCode: 503,
    error: 'Service Unavailable',
    code: BILLING_PROVIDER_ERROR,
    message: 'The payment provider is unreachable. Please try again shortly',
  });

// Equal-length check first: timingSafeEqual throws on different lengths.
export function signatureMatches(
  secret: string,
  data: string | Buffer,
  signature: string,
): boolean {
  const expected = Buffer.from(
    createHmac('sha256', secret).update(data).digest('hex'),
  );
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const fromUnix = (seconds: unknown): Date | null =>
  typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000) : null;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const minor = (value: unknown): bigint | null =>
  typeof value === 'number' && Number.isInteger(value) ? BigInt(value) : null;

type Entity = Record<string, unknown>;

export function toSubscriptionState(entity: Entity): ProviderSubscriptionState {
  const id = text(entity.id);
  const status = STATUSES[String(entity.status)];
  if (!id || !status) {
    throw new Error('Unexpected subscription from Razorpay');
  }
  return {
    providerSubscriptionId: id,
    status,
    currentPeriodStart: fromUnix(entity.current_start),
    currentPeriodEnd: fromUnix(entity.current_end),
    endedAt: fromUnix(entity.ended_at),
    paidCount:
      typeof entity.paid_count === 'number' && entity.paid_count > 0
        ? entity.paid_count
        : 0,
  };
}

export function toPayment(entity: Entity): ProviderPayment {
  const id = text(entity.id);
  const amount = minor(entity.amount);
  if (!id || amount === null) {
    throw new Error('Unexpected payment from Razorpay');
  }
  return {
    providerPaymentId: id,
    status: text(entity.status) ?? 'unknown',
    captured: entity.captured === true,
    amountMinor: amount,
    refundedMinor: minor(entity.amount_refunded) ?? 0n,
    currency: text(entity.currency) ?? 'INR',
    method: text(entity.method),
    providerOrderId: text(entity.order_id),
    providerInvoiceId: text(entity.invoice_id),
    createdAt: fromUnix(entity.created_at),
  };
}

export function toRefund(entity: Entity): ProviderRefund {
  const id = text(entity.id);
  const paymentId = text(entity.payment_id);
  const amount = minor(entity.amount);
  if (!id || !paymentId || amount === null) {
    throw new Error('Unexpected refund from Razorpay');
  }
  return {
    providerRefundId: id,
    providerPaymentId: paymentId,
    amountMinor: amount,
    currency: text(entity.currency) ?? 'INR',
    status: text(entity.status) ?? 'unknown',
    receipt: text(entity.receipt),
    createdAt: fromUnix(entity.created_at),
  };
}

export function toDispute(entity: Entity): ProviderDispute {
  const id = text(entity.id);
  const paymentId = text(entity.payment_id);
  const amount = minor(entity.amount);
  if (!id || !paymentId || amount === null) {
    throw new Error('Unexpected dispute from Razorpay');
  }
  return {
    providerDisputeId: id,
    providerPaymentId: paymentId,
    amountMinor: amount,
    currency: text(entity.currency) ?? 'INR',
    status: text(entity.status) ?? 'unknown',
    reasonCode: text(entity.reason_code),
    respondBy: fromUnix(entity.respond_by),
  };
}

const itemsOf = (list: Entity): Entity[] =>
  Array.isArray(list.items)
    ? list.items.filter(
        (item): item is Entity => typeof item === 'object' && item !== null,
      )
    : [];

export function toInvoice(entity: Entity): ProviderInvoice {
  const id = text(entity.id);
  // An unpaid invoice has amount_paid 0: its amount is the total due.
  const paid = minor(entity.amount_paid);
  const amount = paid !== null && paid > 0n ? paid : minor(entity.amount);
  if (!id || amount === null) {
    throw new Error('Unexpected invoice from Razorpay');
  }
  return {
    providerInvoiceId: id,
    providerSubscriptionId: text(entity.subscription_id),
    providerPaymentId: text(entity.payment_id),
    amountMinor: amount,
    taxMinor: minor(entity.tax_amount),
    currency: text(entity.currency) ?? 'INR',
    status: text(entity.status) ?? 'unknown',
    periodStart: fromUnix(entity.billing_start),
    periodEnd: fromUnix(entity.billing_end),
    invoiceUrl: text(entity.short_url),
    paidAt: fromUnix(entity.paid_at),
    providerOrderId: text(entity.order_id),
  };
}

const header = (
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null => {
  const value = headers[name];
  return typeof value === 'string' && value !== '' ? value : null;
};

const entityOf = (payload: unknown, name: string): Entity | undefined => {
  const wrapper = (
    payload as Record<string, { entity?: Entity } | undefined>
  )?.[name];
  return wrapper?.entity;
};

export class RazorpayClient implements BillingProviderClient {
  readonly provider = 'RAZORPAY' as const;
  readonly publicKey: string;

  constructor(private readonly config: RazorpayConfig) {
    this.publicKey = config.keyId;
  }

  private async call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: object,
  ): Promise<Entity> {
    const auth = Buffer.from(
      `${this.config.keyId}:${this.config.keySecret}`,
    ).toString('base64');
    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      };
      if (body) {
        init.body = JSON.stringify(body);
      }
      response = await fetch(`${API}${path}`, init);
    } catch (error) {
      logger.error(
        `${method} ${path.split('/')[1]} failed: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      throw providerDown();
    }
    const json = (await response.json().catch(() => ({}))) as Entity;
    if (!response.ok) {
      const code = (json.error as Entity | undefined)?.code;
      logger.error(
        `${method} ${path.split('/')[1]} answered ${response.status}${typeof code === 'string' ? ` ${code}` : ''}`,
      );
      throw response.status >= 500 ? providerDown() : providerError();
    }
    return json;
  }

  async createPlan(input: {
    name: string;
    description: string | null;
    period: BillingPeriod;
    amountMinor: bigint;
    currency: string;
  }): Promise<{ providerPlanId: string }> {
    const plan = await this.call('POST', '/plans', {
      period: PERIOD[input.period],
      interval: 1,
      item: {
        name: input.name,
        amount: Number(input.amountMinor),
        currency: input.currency,
        ...(input.description ? { description: input.description } : {}),
      },
    });
    const id = text(plan.id);
    if (!id) {
      throw providerError();
    }
    return { providerPlanId: id };
  }

  async createCustomer(input: {
    name: string;
    email: string;
    contact: string;
    gstin: string | null;
    userId: string;
  }): Promise<{ providerCustomerId: string }> {
    // fail_existing 0: an existing customer with this email is returned
    // instead of an error, so a retry after a lost answer is safe.
    const customer = await this.call('POST', '/customers', {
      name: input.name,
      email: input.email,
      contact: input.contact,
      fail_existing: '0',
      ...(input.gstin ? { gstin: input.gstin } : {}),
      notes: { userId: input.userId },
    });
    const id = text(customer.id);
    if (!id) {
      throw providerError();
    }
    return { providerCustomerId: id };
  }

  async updateCustomer(
    providerCustomerId: string,
    input: {
      name: string;
      email: string;
      contact: string;
      gstin: string | null;
    },
  ): Promise<void> {
    await this.call(
      'PUT',
      `/customers/${encodeURIComponent(providerCustomerId)}`,
      {
        name: input.name,
        email: input.email,
        contact: input.contact,
        gstin: input.gstin,
      },
    );
  }

  async createSubscription(input: {
    providerPlanId: string;
    providerCustomerId: string;
    period: BillingPeriod;
    userId: string;
    priceId: string;
  }): Promise<ProviderSubscriptionState> {
    // customer_notify 1: Razorpay emails the customer its receipts and GST
    // invoices. The gateway emails only the changes of state.
    return toSubscriptionState(
      await this.call('POST', '/subscriptions', {
        plan_id: input.providerPlanId,
        customer_id: input.providerCustomerId,
        total_count: TOTAL_COUNT[input.period],
        quantity: 1,
        customer_notify: 1,
        notes: { userId: input.userId, priceId: input.priceId },
      }),
    );
  }

  async fetchSubscription(
    providerSubscriptionId: string,
  ): Promise<ProviderSubscriptionState> {
    return toSubscriptionState(
      await this.call(
        'GET',
        `/subscriptions/${encodeURIComponent(providerSubscriptionId)}`,
      ),
    );
  }

  async cancelSubscription(
    providerSubscriptionId: string,
    atPeriodEnd: boolean,
  ): Promise<ProviderSubscriptionState> {
    return toSubscriptionState(
      await this.call(
        'POST',
        `/subscriptions/${encodeURIComponent(providerSubscriptionId)}/cancel`,
        { cancel_at_cycle_end: atPeriodEnd ? 1 : 0 },
      ),
    );
  }

  verifyCheckout(proof: CheckoutProof): boolean {
    return signatureMatches(
      this.config.keySecret,
      `${proof.paymentId}|${proof.subscriptionId}`,
      proof.signature,
    );
  }

  verifyOrderPayment(proof: OrderPaymentProof): boolean {
    return signatureMatches(
      this.config.keySecret,
      `${proof.orderId}|${proof.paymentId}`,
      proof.signature,
    );
  }

  // email_notify 1: Razorpay emails the customer the invoice and its link.
  async createInvoice(input: {
    providerCustomerId: string;
    line: InvoiceLine;
    currency: string;
    expireBy: Date;
    notes: Record<string, string>;
  }): Promise<ProviderInvoice> {
    return toInvoice(
      await this.call('POST', '/invoices', {
        type: 'invoice',
        customer_id: input.providerCustomerId,
        line_items: [
          {
            name: input.line.name,
            description: input.line.description,
            amount: Number(input.line.unitAmountMinor),
            currency: input.currency,
            quantity: input.line.quantity,
          },
        ],
        currency: input.currency,
        expire_by: Math.floor(input.expireBy.getTime() / 1000),
        sms_notify: 0,
        email_notify: 1,
        notes: input.notes,
      }),
    );
  }

  async fetchInvoice(providerInvoiceId: string): Promise<ProviderInvoice> {
    return toInvoice(
      await this.call(
        'GET',
        `/invoices/${encodeURIComponent(providerInvoiceId)}`,
      ),
    );
  }

  async cancelInvoice(providerInvoiceId: string): Promise<ProviderInvoice> {
    return toInvoice(
      await this.call(
        'POST',
        `/invoices/${encodeURIComponent(providerInvoiceId)}/cancel`,
      ),
    );
  }

  async listSubscriptionInvoices(
    providerSubscriptionId: string,
  ): Promise<ProviderInvoice[]> {
    const list = await this.call(
      'GET',
      `/invoices?subscription_id=${encodeURIComponent(providerSubscriptionId)}&count=100`,
    );
    return itemsOf(list).map(toInvoice);
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    return toPayment(
      await this.call(
        'GET',
        `/payments/${encodeURIComponent(providerPaymentId)}`,
      ),
    );
  }

  // speed normal: the standard 5–7 working days, with no fee.
  async createRefund(input: {
    providerPaymentId: string;
    amountMinor: bigint;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<ProviderRefund> {
    return toRefund(
      await this.call(
        'POST',
        `/payments/${encodeURIComponent(input.providerPaymentId)}/refund`,
        {
          amount: Number(input.amountMinor),
          speed: 'normal',
          receipt: input.receipt,
          notes: input.notes,
        },
      ),
    );
  }

  async listPaymentRefunds(
    providerPaymentId: string,
  ): Promise<ProviderRefund[]> {
    const list = await this.call(
      'GET',
      `/payments/${encodeURIComponent(providerPaymentId)}/refunds?count=100`,
    );
    return itemsOf(list).map(toRefund);
  }

  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): ProviderEvent | null {
    const signature = header(headers, 'x-razorpay-signature');
    const eventId = header(headers, 'x-razorpay-event-id');
    if (
      !signature ||
      !eventId ||
      !signatureMatches(this.config.webhookSecret, rawBody, signature)
    ) {
      throw new BadRequestException('Invalid webhook signature');
    }
    let body: Entity;
    try {
      body = JSON.parse(rawBody.toString('utf8')) as Entity;
    } catch {
      throw new BadRequestException('Invalid webhook body');
    }
    const type = text(body.event);
    const createdAt = fromUnix(body.created_at);
    if (!type || !createdAt) {
      throw new BadRequestException('Invalid webhook body');
    }
    if (type.startsWith('subscription.')) {
      const entity = entityOf(body.payload, 'subscription');
      // subscription.charged also carries the payment, which names its invoice.
      const payment = entityOf(body.payload, 'payment');
      return entity
        ? {
            eventId,
            type,
            createdAt,
            subscription: toSubscriptionState(entity),
            chargedInvoiceId:
              type === 'subscription.charged' && payment
                ? text(payment.invoice_id)
                : null,
          }
        : null;
    }
    // invoice.expired: an invoice the gateway issued wasn't paid in time.
    if (type === 'invoice.paid' || type === 'invoice.expired') {
      const entity = entityOf(body.payload, 'invoice');
      return entity
        ? { eventId, type, createdAt, invoice: toInvoice(entity) }
        : null;
    }
    // A failed payment: the bank reverses any debit by itself. Recorded so
    // support can find it.
    if (type === 'payment.failed') {
      const entity = entityOf(body.payload, 'payment');
      return entity
        ? { eventId, type, createdAt, payment: toPayment(entity) }
        : null;
    }
    if (
      type === 'refund.created' ||
      type === 'refund.processed' ||
      type === 'refund.failed'
    ) {
      const entity = entityOf(body.payload, 'refund');
      return entity
        ? { eventId, type, createdAt, refund: toRefund(entity) }
        : null;
    }
    if (type.startsWith('payment.dispute.')) {
      const entity = entityOf(body.payload, 'dispute');
      return entity
        ? { eventId, type, createdAt, dispute: toDispute(entity) }
        : null;
    }
    return null;
  }
}

// Throws 503 BILLING_UNAVAILABLE when the RAZORPAY_* variables aren't set.
export function billingProvider(): BillingProviderClient {
  const config = razorpayConfig();
  if (!config) {
    throw billingUnavailable();
  }
  return new RazorpayClient(config);
}
