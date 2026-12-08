import { createHmac } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  billingProvider,
  RazorpayClient,
  signatureMatches,
} from './razorpay.js';

const config = {
  keyId: 'rzp_test_abc123',
  keySecret: 'key-secret-value',
  webhookSecret: 'webhook-secret-value',
};

const hmac = (secret: string, data: string | Buffer) =>
  createHmac('sha256', secret).update(data).digest('hex');

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const SUBSCRIPTION = {
  id: 'sub_123',
  entity: 'subscription',
  status: 'active',
  current_start: 1_767_225_600,
  current_end: 1_769_904_000,
  ended_at: null,
};

describe('Razorpay', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>;
  let logged: string[];

  beforeEach(() => {
    fetchMock = vi.spyOn(globalThis, 'fetch');
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((message) => {
        logged.push(String(message));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('billingProvider', () => {
    it('answers 503 BILLING_UNAVAILABLE without the three variables', () => {
      vi.stubEnv('RAZORPAY_KEY_ID', config.keyId);
      vi.stubEnv('RAZORPAY_KEY_SECRET', '');
      vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', '');
      const error = (() => {
        try {
          billingProvider();
        } catch (caught) {
          return caught as ServiceUnavailableException;
        }
      })();
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error?.getResponse()).toMatchObject({
        code: 'BILLING_UNAVAILABLE',
      });
    });

    it('builds the client from the environment', () => {
      vi.stubEnv('RAZORPAY_KEY_ID', config.keyId);
      vi.stubEnv('RAZORPAY_KEY_SECRET', config.keySecret);
      vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', config.webhookSecret);
      expect(billingProvider().publicKey).toBe(config.keyId);
    });
  });

  describe('signatureMatches', () => {
    it('accepts the right HMAC and refuses anything else', () => {
      const signature = hmac('secret', 'data');
      expect(signatureMatches('secret', 'data', signature)).toBe(true);
      expect(signatureMatches('secret', 'data!', signature)).toBe(false);
      expect(signatureMatches('other', 'data', signature)).toBe(false);
      expect(signatureMatches('secret', 'data', signature.slice(1))).toBe(
        false,
      );
      expect(signatureMatches('secret', 'data', '')).toBe(false);
    });
  });

  describe('verifyCheckout', () => {
    const client = new RazorpayClient(config);

    it('checks payment_id|subscription_id with the key secret', () => {
      const proof = {
        paymentId: 'pay_1',
        subscriptionId: 'sub_1',
        signature: hmac(config.keySecret, 'pay_1|sub_1'),
      };
      expect(client.verifyCheckout(proof)).toBe(true);
      expect(client.verifyCheckout({ ...proof, subscriptionId: 'sub_2' })).toBe(
        false,
      );
      expect(
        client.verifyCheckout({
          ...proof,
          signature: hmac(config.webhookSecret, 'pay_1|sub_1'),
        }),
      ).toBe(false);
    });
  });

  describe('verifyOrderPayment', () => {
    const client = new RazorpayClient(config);

    it('checks order_id|payment_id with the key secret', () => {
      const proof = {
        paymentId: 'pay_1',
        orderId: 'order_1',
        signature: hmac(config.keySecret, 'order_1|pay_1'),
      };
      expect(client.verifyOrderPayment(proof)).toBe(true);
      expect(client.verifyOrderPayment({ ...proof, orderId: 'order_2' })).toBe(
        false,
      );
      expect(
        client.verifyOrderPayment({
          ...proof,
          signature: hmac(config.keySecret, 'pay_1|order_1'),
        }),
      ).toBe(false);
    });
  });

  describe('parseWebhook', () => {
    const client = new RazorpayClient(config);
    const signed = (body: object, eventId = 'evt_1') => {
      const raw = Buffer.from(JSON.stringify(body));
      return {
        raw,
        headers: {
          'x-razorpay-signature': hmac(config.webhookSecret, raw),
          'x-razorpay-event-id': eventId,
        },
      };
    };

    it('reads a subscription event', () => {
      const { raw, headers } = signed({
        event: 'subscription.activated',
        created_at: 1_767_225_700,
        payload: { subscription: { entity: SUBSCRIPTION } },
      });
      expect(client.parseWebhook(raw, headers)).toEqual({
        eventId: 'evt_1',
        type: 'subscription.activated',
        createdAt: new Date(1_767_225_700_000),
        subscription: {
          providerSubscriptionId: 'sub_123',
          status: 'ACTIVE',
          currentPeriodStart: new Date(1_767_225_600_000),
          currentPeriodEnd: new Date(1_769_904_000_000),
          endedAt: null,
          paidCount: 0,
        },
        chargedInvoiceId: null,
      });
    });

    it("names the invoice a charge paid, from the event's payment", () => {
      const { raw, headers } = signed({
        event: 'subscription.charged',
        created_at: 1_767_225_700,
        payload: {
          subscription: { entity: SUBSCRIPTION },
          payment: { entity: { id: 'pay_1', invoice_id: 'inv_1' } },
        },
      });
      expect(client.parseWebhook(raw, headers)).toMatchObject({
        type: 'subscription.charged',
        chargedInvoiceId: 'inv_1',
        subscription: { currentPeriodStart: new Date(1_767_225_600_000) },
      });
    });

    it('reads a paid invoice', () => {
      const { raw, headers } = signed({
        event: 'invoice.paid',
        created_at: 1_767_225_700,
        payload: {
          invoice: {
            entity: {
              id: 'inv_1',
              subscription_id: 'sub_123',
              payment_id: 'pay_1',
              status: 'paid',
              amount: 99_900,
              amount_paid: 99_900,
              tax_amount: 15_239,
              currency: 'INR',
              billing_start: 1_767_225_600,
              billing_end: 1_769_904_000,
              short_url: 'https://rzp.io/i/abc',
              paid_at: 1_767_225_650,
            },
          },
        },
      });
      expect(client.parseWebhook(raw, headers)?.invoice).toEqual({
        providerInvoiceId: 'inv_1',
        providerSubscriptionId: 'sub_123',
        providerPaymentId: 'pay_1',
        amountMinor: 99_900n,
        taxMinor: 15_239n,
        currency: 'INR',
        status: 'paid',
        periodStart: new Date(1_767_225_600_000),
        periodEnd: new Date(1_769_904_000_000),
        invoiceUrl: 'https://rzp.io/i/abc',
        paidAt: new Date(1_767_225_650_000),
        providerOrderId: null,
      });
    });

    it("reads a company invoice's payment and expiry, outside any subscription", () => {
      const entity = {
        id: 'inv_2',
        subscription_id: null,
        order_id: 'order_2',
        payment_id: null,
        status: 'expired',
        amount: 29_700,
        amount_paid: 0,
        currency: 'INR',
        short_url: 'https://rzp.io/i/def',
      };
      const expired = signed({
        event: 'invoice.expired',
        created_at: 1_767_225_700,
        payload: { invoice: { entity } },
      });
      expect(client.parseWebhook(expired.raw, expired.headers)).toMatchObject({
        type: 'invoice.expired',
        invoice: {
          providerInvoiceId: 'inv_2',
          providerSubscriptionId: null,
          providerOrderId: 'order_2',
          amountMinor: 29_700n,
          status: 'expired',
        },
      });

      const paid = signed(
        {
          event: 'invoice.paid',
          created_at: 1_767_225_800,
          payload: {
            invoice: {
              entity: {
                ...entity,
                status: 'paid',
                payment_id: 'pay_2',
                amount_paid: 29_700,
                paid_at: 1_767_225_790,
              },
            },
          },
        },
        'evt_2',
      );
      expect(
        client.parseWebhook(paid.raw, paid.headers)?.invoice,
      ).toMatchObject({
        providerSubscriptionId: null,
        providerPaymentId: 'pay_2',
        status: 'paid',
        paidAt: new Date(1_767_225_790_000),
      });
    });

    it('ignores events it has no use for', () => {
      const { raw, headers } = signed({
        event: 'payment.captured',
        created_at: 1_767_225_700,
        payload: {},
      });
      expect(client.parseWebhook(raw, headers)).toBeNull();
    });

    it('reads a failed payment, a refund and a dispute', () => {
      const failed = signed({
        event: 'payment.failed',
        created_at: 1_767_225_700,
        payload: {
          payment: {
            entity: {
              id: 'pay_9',
              status: 'failed',
              amount: 29_700,
              order_id: 'order_1',
              email: 'ada@cipherion.test',
            },
          },
        },
      });
      expect(client.parseWebhook(failed.raw, failed.headers)).toMatchObject({
        type: 'payment.failed',
        payment: {
          providerPaymentId: 'pay_9',
          status: 'failed',
          captured: false,
          providerOrderId: 'order_1',
        },
      });

      const refund = signed({
        event: 'refund.processed',
        created_at: 1_767_225_700,
        payload: {
          refund: {
            entity: {
              id: 'rfnd_1',
              payment_id: 'pay_9',
              amount: 10_000,
              currency: 'INR',
              status: 'processed',
              receipt: 'refund-row-1',
            },
          },
          payment: { entity: { id: 'pay_9', amount: 29_700 } },
        },
      });
      expect(client.parseWebhook(refund.raw, refund.headers)).toMatchObject({
        type: 'refund.processed',
        refund: {
          providerRefundId: 'rfnd_1',
          providerPaymentId: 'pay_9',
          amountMinor: 10_000n,
          status: 'processed',
          receipt: 'refund-row-1',
        },
      });

      const dispute = signed({
        event: 'payment.dispute.created',
        created_at: 1_767_225_700,
        payload: {
          dispute: {
            entity: {
              id: 'disp_1',
              payment_id: 'pay_9',
              amount: 29_700,
              currency: 'INR',
              status: 'open',
              reason_code: 'chargeback',
              respond_by: 1_767_830_400,
            },
          },
        },
      });
      expect(client.parseWebhook(dispute.raw, dispute.headers)).toMatchObject({
        type: 'payment.dispute.created',
        dispute: {
          providerDisputeId: 'disp_1',
          status: 'open',
          respondBy: new Date(1_767_830_400_000),
        },
      });
    });

    it('refuses a wrong signature, a changed body or a missing event id', () => {
      const { raw, headers } = signed({
        event: 'subscription.halted',
        created_at: 1,
        payload: { subscription: { entity: SUBSCRIPTION } },
      });
      const changed = Buffer.from(
        raw.toString().replace('halted', 'activated'),
      );
      expect(() => client.parseWebhook(changed, headers)).toThrow(
        BadRequestException,
      );
      expect(() =>
        client.parseWebhook(raw, {
          ...headers,
          'x-razorpay-signature': hmac('wrong', raw),
        }),
      ).toThrow(BadRequestException);
      expect(() =>
        client.parseWebhook(raw, {
          'x-razorpay-signature': headers['x-razorpay-signature'],
        }),
      ).toThrow(BadRequestException);
    });
  });

  describe('API calls', () => {
    const client = new RazorpayClient(config);

    it('creates a subscription with Basic auth and a deadline', async () => {
      fetchMock.mockResolvedValue(
        json(200, { ...SUBSCRIPTION, status: 'created', current_start: null }),
      );

      const state = await client.createSubscription({
        providerPlanId: 'plan_1',
        providerCustomerId: 'cust_1',
        period: 'YEARLY',
        userId: 'user-1',
        priceId: 'price-1',
      });

      expect(state).toMatchObject({
        providerSubscriptionId: 'sub_123',
        status: 'CREATED',
        currentPeriodStart: null,
      });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.razorpay.com/v1/subscriptions');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>).authorization).toBe(
        `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString('base64')}`,
      );
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(init.body as string)).toEqual({
        plan_id: 'plan_1',
        customer_id: 'cust_1',
        total_count: 10,
        quantity: 1,
        customer_notify: 1,
        notes: { userId: 'user-1', priceId: 'price-1' },
      });
    });

    it('sends no body on a GET', async () => {
      fetchMock.mockResolvedValue(json(200, SUBSCRIPTION));
      await client.fetchSubscription('sub_123');
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.razorpay.com/v1/subscriptions/sub_123');
      expect(init.body).toBeUndefined();
    });

    it('maps a refusal to 502 and an outage to 503, logging no secret or body', async () => {
      fetchMock.mockResolvedValueOnce(
        json(400, {
          error: {
            code: 'BAD_REQUEST_ERROR',
            description: 'secret detail ada@cipherion.test',
          },
        }),
      );
      await expect(client.fetchSubscription('sub_1')).rejects.toBeInstanceOf(
        BadGatewayException,
      );

      fetchMock.mockResolvedValueOnce(json(503, {}));
      await expect(client.fetchSubscription('sub_1')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );

      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(client.fetchSubscription('sub_1')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );

      expect(logged.join('\n')).toContain('BAD_REQUEST_ERROR');
      for (const secret of [
        config.keySecret,
        config.webhookSecret,
        'ada@cipherion.test',
        'secret detail',
      ]) {
        expect(logged.join('\n')).not.toContain(secret);
      }
    });

    it('cancels at the end of the period', async () => {
      fetchMock.mockResolvedValue(json(200, SUBSCRIPTION));
      await client.cancelSubscription('sub_123', true);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        'https://api.razorpay.com/v1/subscriptions/sub_123/cancel',
      );
      expect(JSON.parse(init.body as string)).toEqual({
        cancel_at_cycle_end: 1,
      });
    });

    it('issues an invoice that Razorpay emails, with its order for Checkout', async () => {
      fetchMock.mockResolvedValue(
        json(200, {
          id: 'inv_3',
          order_id: 'order_3',
          status: 'issued',
          amount: 29_700,
          amount_paid: 0,
          currency: 'INR',
          short_url: 'https://rzp.io/i/ghi',
        }),
      );

      await expect(
        client.createInvoice({
          providerCustomerId: 'cust_1',
          line: {
            name: 'Business seats',
            description: '1 April to 1 May 2027',
            unitAmountMinor: 9_900n,
            quantity: 3,
          },
          currency: 'INR',
          expireBy: new Date('2027-04-04T00:00:00.000Z'),
          notes: { subscriptionId: 'subscription-1' },
        }),
      ).resolves.toMatchObject({
        providerInvoiceId: 'inv_3',
        providerOrderId: 'order_3',
        amountMinor: 29_700n,
        status: 'issued',
        invoiceUrl: 'https://rzp.io/i/ghi',
      });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.razorpay.com/v1/invoices');
      expect(JSON.parse(init.body as string)).toEqual({
        type: 'invoice',
        customer_id: 'cust_1',
        line_items: [
          {
            name: 'Business seats',
            description: '1 April to 1 May 2027',
            amount: 9_900,
            currency: 'INR',
            quantity: 3,
          },
        ],
        currency: 'INR',
        expire_by: 1_806_796_800,
        sms_notify: 0,
        email_notify: 1,
        notes: { subscriptionId: 'subscription-1' },
      });
    });

    it('fetches and cancels an invoice', async () => {
      const issued = {
        id: 'inv_3',
        status: 'cancelled',
        amount: 29_700,
        amount_paid: 0,
      };
      fetchMock.mockImplementation(async () => json(200, issued));
      await client.fetchInvoice('inv_3');
      await client.cancelInvoice('inv_3');
      expect(fetchMock.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        'https://api.razorpay.com/v1/invoices/inv_3',
        'https://api.razorpay.com/v1/invoices/inv_3/cancel',
      ]);
      expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe('POST');
    });

    it('creates a monthly plan in paise', async () => {
      fetchMock.mockResolvedValue(json(200, { id: 'plan_9' }));
      await expect(
        client.createPlan({
          name: 'Pro (monthly)',
          description: null,
          period: 'MONTHLY',
          amountMinor: 99_900n,
          currency: 'INR',
        }),
      ).resolves.toEqual({ providerPlanId: 'plan_9' });
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toEqual({
        period: 'monthly',
        interval: 1,
        item: { name: 'Pro (monthly)', amount: 99_900, currency: 'INR' },
      });
    });

    const REFUND_ENTITY = {
      id: 'rfnd_1',
      payment_id: 'pay_1',
      amount: 29_700,
      currency: 'INR',
      status: 'pending',
      receipt: 'refund-row-1',
      created_at: 1_767_225_700,
    };

    it('refunds a payment at normal speed, with the receipt', async () => {
      fetchMock.mockResolvedValue(json(200, REFUND_ENTITY));
      await expect(
        client.createRefund({
          providerPaymentId: 'pay_1',
          amountMinor: 29_700n,
          receipt: 'refund-row-1',
          notes: { refundId: 'refund-row-1' },
        }),
      ).resolves.toEqual({
        providerRefundId: 'rfnd_1',
        providerPaymentId: 'pay_1',
        amountMinor: 29_700n,
        currency: 'INR',
        status: 'pending',
        receipt: 'refund-row-1',
        createdAt: new Date(1_767_225_700_000),
      });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.razorpay.com/v1/payments/pay_1/refund');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        amount: 29_700,
        speed: 'normal',
        receipt: 'refund-row-1',
        notes: { refundId: 'refund-row-1' },
      });
    });

    it("lists a payment's refunds, and reads a payment without its card or contact", async () => {
      fetchMock.mockResolvedValueOnce(
        json(200, { count: 1, items: [REFUND_ENTITY] }),
      );
      await expect(client.listPaymentRefunds('pay_1')).resolves.toMatchObject([
        { providerRefundId: 'rfnd_1', receipt: 'refund-row-1' },
      ]);
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://api.razorpay.com/v1/payments/pay_1/refunds?count=100',
      );

      fetchMock.mockResolvedValueOnce(
        json(200, {
          id: 'pay_1',
          status: 'captured',
          captured: true,
          amount: 29_700,
          amount_refunded: 10_000,
          currency: 'INR',
          method: 'card',
          order_id: 'order_1',
          invoice_id: 'inv_1',
          email: 'ada@cipherion.test',
          contact: '+919876543210',
          card: { last4: '1111' },
          created_at: 1_767_225_700,
        }),
      );
      const payment = await client.fetchPayment('pay_1');
      expect(payment).toEqual({
        providerPaymentId: 'pay_1',
        status: 'captured',
        captured: true,
        amountMinor: 29_700n,
        refundedMinor: 10_000n,
        currency: 'INR',
        method: 'card',
        providerOrderId: 'order_1',
        providerInvoiceId: 'inv_1',
        createdAt: new Date(1_767_225_700_000),
      });
    });

    it("lists a subscription's charges", async () => {
      fetchMock.mockResolvedValue(
        json(200, {
          items: [
            {
              id: 'inv_1',
              status: 'paid',
              amount: 99_900,
              amount_paid: 99_900,
            },
          ],
        }),
      );
      await expect(
        client.listSubscriptionInvoices('sub_123'),
      ).resolves.toMatchObject([
        { providerInvoiceId: 'inv_1', status: 'paid' },
      ]);
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://api.razorpay.com/v1/invoices?subscription_id=sub_123&count=100',
      );
    });
  });
});
