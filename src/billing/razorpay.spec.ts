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
  });
});
