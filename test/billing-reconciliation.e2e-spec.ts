import { createHmac, randomBytes } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { clearPaidPlanCache } from './../src/billing/paid-plan.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { hashAdminKey } from './../src/master/admin-keys.js';
import { useMasterEmailsForTests } from './../src/master/master-accounts.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import {
  type SignedInUser,
  signUpVerified,
  TEST_PASSWORD,
} from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

const KEY_ID = 'rzp_test_e2erecon';
const KEY_SECRET = 'e2e-key-secret';
const WEBHOOK_SECRET = 'e2e-webhook-secret';
const PHONE = '+919876543210';

interface FakeInvoice {
  id: string;
  order_id: string;
  status: string;
  amount: number;
  amount_paid: number;
  currency: string;
  short_url: string;
  payment_id: string | null;
  paid_at: number | null;
  subscription_id: null;
}

interface FakePayment {
  id: string;
  status: string;
  captured: boolean;
  amount: number;
  amount_refunded: number;
  currency: string;
  method: string;
  order_id: string;
  invoice_id: string;
  created_at: number;
}

interface FakeRefund {
  id: string;
  payment_id: string;
  amount: number;
  currency: string;
  status: string;
  receipt: string;
  created_at: number;
}

// A charge the gateway never heard about, and a payment it couldn't serve,
// against the .env.dev databases with Razorpay replaced by an in-memory fake:
// found by Re-sync, alerted, looked up, and refunded with an admin key plus a
// master's password. Every row made here is removed after, because the dev
// database is shared.
describe('Billing reconciliation and refunds (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const code = `e2e-recon-${stamp}`;
  const emails: string[] = [];
  const userIds: string[] = [];
  const eventIds: string[] = [];
  const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
  let keyId: string;
  let master: SignedInUser;
  let company: SignedInUser;
  let priceId: string;
  let subscriptionId: string;
  let lateInvoice: FakeInvoice;
  let alertId: string;

  // The fake Razorpay.
  const invoices = new Map<string, FakeInvoice>();
  const payments = new Map<string, FakePayment>();
  const refunds: FakeRefund[] = [];
  const refundCalls: object[] = [];
  let counter = 0;
  const realFetch = globalThis.fetch;
  const reply = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fakeRazorpay = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== 'api.razorpay.com') {
      return realFetch(input, init);
    }
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace('/v1', '');
    const body: unknown =
      typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    counter += 1;
    if (method === 'POST' && path === '/customers') {
      return reply({ id: `cust_e2e${stamp}${counter}` });
    }
    if (method === 'POST' && path === '/invoices') {
      const [line] = (
        body as { line_items: { amount: number; quantity: number }[] }
      ).line_items;
      const invoice: FakeInvoice = {
        id: `inv_e2e${stamp}${counter}`,
        order_id: `order_e2e${stamp}${counter}`,
        status: 'issued',
        amount: line.amount * line.quantity,
        amount_paid: 0,
        currency: 'INR',
        short_url: `https://rzp.io/i/e2e${counter}`,
        payment_id: null,
        paid_at: null,
        subscription_id: null,
      };
      invoices.set(invoice.id, invoice);
      return reply(invoice);
    }
    const invoiceMatch = /^\/invoices\/([^/]+)(\/cancel)?$/.exec(path);
    const invoice = invoiceMatch && invoices.get(invoiceMatch[1]);
    if (invoice) {
      if (invoiceMatch[2]) {
        // Razorpay refuses to cancel a paid invoice.
        if (invoice.status === 'paid') {
          return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400);
        }
        invoice.status = 'cancelled';
      }
      return reply(invoice);
    }
    const paymentMatch = /^\/payments\/([^/]+)(\/refunds?)?$/.exec(path);
    const payment = paymentMatch && payments.get(paymentMatch[1]);
    if (payment && !paymentMatch[2]) {
      return reply(payment);
    }
    if (payment && paymentMatch[2] === '/refunds') {
      return reply({
        items: refunds.filter(({ payment_id }) => payment_id === payment.id),
      });
    }
    if (payment && method === 'POST' && paymentMatch[2] === '/refund') {
      refundCalls.push(body as object);
      const { amount, receipt } = body as { amount: number; receipt: string };
      payment.amount_refunded += amount;
      const refund: FakeRefund = {
        id: `rfnd_${randomBytes(6).toString('hex')}`,
        payment_id: payment.id,
        amount,
        currency: 'INR',
        status: 'pending',
        receipt,
        created_at: Math.floor(Date.now() / 1000),
      };
      refunds.push(refund);
      return reply(refund);
    }
    return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400);
  };
  // What a customer paying in Checkout does to the fake. No webhook.
  const pay = (invoice: FakeInvoice) => {
    const id = `pay_${randomBytes(6).toString('hex')}`;
    invoice.status = 'paid';
    invoice.amount_paid = invoice.amount;
    invoice.payment_id = id;
    invoice.paid_at = Math.floor(Date.now() / 1000);
    payments.set(id, {
      id,
      status: 'captured',
      captured: true,
      amount: invoice.amount,
      amount_refunded: 0,
      currency: 'INR',
      method: 'upi',
      order_id: invoice.order_id,
      invoice_id: invoice.id,
      created_at: invoice.paid_at,
    });
    return invoice;
  };
  const invoiceByOrder = (orderId: string) =>
    [...invoices.values()].find((found) => found.order_id === orderId)!;

  const call = (
    who: SignedInUser,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: who.cookie },
      payload,
    });
  const asAdmin = (
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${key}` },
      payload,
    });
  const webhook = (event: string, payload: object) => {
    const eventId = `evt_${randomBytes(6).toString('hex')}`;
    eventIds.push(eventId);
    const raw = JSON.stringify({
      entity: 'event',
      event,
      payload,
      created_at: Math.floor(Date.now() / 1000),
    });
    return app.inject({
      method: 'POST',
      url: '/api/v1/billing/webhooks/razorpay',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': createHmac('sha256', WEBHOOK_SECRET)
          .update(raw)
          .digest('hex'),
        'x-razorpay-event-id': eventId,
      },
      payload: raw,
    });
  };
  const signUp = async (name: string) => {
    const email = `e2e-recon-${name}-${stamp}@cipherion.test`;
    emails.push(email);
    const user = await signUpVerified(app, `E2E ${name}`, email);
    userIds.push(user.id);
    return user;
  };

  beforeAll(async () => {
    vi.stubEnv('RAZORPAY_KEY_ID', KEY_ID);
    vi.stubEnv('RAZORPAY_KEY_SECRET', KEY_SECRET);
    vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', WEBHOOK_SECRET);
    vi.spyOn(globalThis, 'fetch').mockImplementation(fakeRazorpay);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { rawBody: true },
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    master = await signUp('master');
    company = await signUp('company');
    useMasterEmailsForTests([master.email]);
    ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
      data: {
        name: `e2e reconciliation ${stamp}`,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, 16),
        createdByUserId: master.id,
      },
      select: { id: true },
    }));

    const plan = await asAdmin('POST', '/admin/billing/plans', {
      code,
      name: 'E2E Recon',
      accountType: 'COMPANY',
      maxProjects: 5,
      maxGroupsPerProject: 10,
      maxPeoplePerGroup: null,
      maxDevices: null,
      maxEncryptionsPerMonth: null,
      maxDecryptionsPerMonth: null,
    });
    expect(plan.statusCode, plan.body).toBe(201);
    const priced = await asAdmin(
      'POST',
      `/admin/billing/plans/${plan.json<{ id: string }>().id}/prices`,
      { period: 'MONTHLY', amountMinor: 9_900 },
    );
    expect(priced.statusCode, priced.body).toBe(201);
    priceId = priced.json<{ prices: { id: string }[] }>().prices[0].id;

    for (const [method, path, payload] of [
      [
        'PUT',
        '/dashboard/account-type',
        { accountType: 'COMPANY', companyName: 'E2E Recon Corp' },
      ],
      ['PATCH', '/dashboard/profile', { phoneNumber: PHONE }],
      ['PUT', '/dashboard/billing/details', { billingState: '27' }],
    ] as const) {
      const response = await call(company, method, path, payload);
      expect(response.statusCode, response.body).toBe(200);
    }
  });

  afterAll(async () => {
    const subscriptions = await cipseqPrisma.subscription.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });
    const subscriptionIds = subscriptions.map(({ id }) => id);
    await cipseqPrisma.$transaction([
      cipseqPrisma.billingRefund.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.billingAlert.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.billingDispute.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.seatChange.deleteMany({
        where: { subscriptionId: { in: subscriptionIds } },
      }),
      cipseqPrisma.billingInvoice.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.paymentEvent.deleteMany({
        where: { eventId: { in: eventIds } },
      }),
      cipseqPrisma.subscription.deleteMany({
        where: { id: { in: subscriptionIds } },
      }),
      cipseqPrisma.billingCustomer.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.billingPrice.deleteMany({ where: { plan: { code } } }),
      cipseqPrisma.billingPlan.deleteMany({ where: { code } }),
      cipseqPrisma.auditEvent.deleteMany({
        where: { userId: { in: userIds } },
      }),
      cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } }),
    ]);
    for (const email of emails) {
      await deleteTestUser(email);
    }
    clearPaidPlanCache();
    useMasterEmailsForTests([]);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await app.close();
  });

  it('finds a payment whose webhook was lost, with Re-sync, and starts the plan', async () => {
    const subscribed = await call(
      company,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId, seats: 2 },
    );
    expect(subscribed.statusCode, subscribed.body).toBe(200);
    const checkout = subscribed.json<{
      subscriptionId: string;
      invoice: { providerOrderId: string };
    }>();
    subscriptionId = checkout.subscriptionId;
    // Paid in Checkout; the tab is closed and the webhook never arrives.
    pay(invoiceByOrder(checkout.invoice.providerOrderId));

    const before = await call(company, 'GET', '/dashboard/billing');
    expect(
      before.json<{ subscription: { status: string } }>().subscription,
    ).toMatchObject({ status: 'CREATED' });

    const resynced = await asAdmin(
      'POST',
      `/admin/billing/customers/${company.id}/resync`,
    );
    expect(resynced.statusCode, resynced.body).toBe(200);
    expect(resynced.json()).toMatchObject({
      checked: 1,
      changed: 1,
      failed: 0,
      customer: { subscriptions: [{ id: subscriptionId, status: 'ACTIVE' }] },
    });
    const audit = await cipseqPrisma.auditEvent.findFirst({
      where: { userId: company.id, action: 'subscription.status_changed' },
      select: { metadata: true },
    });
    expect(audit?.metadata).toMatchObject({
      to: 'ACTIVE',
      source: 'reconcile',
    });
  });

  it('raises one alert for an invoice paid after the plan ended', async () => {
    const added = await call(company, 'POST', '/dashboard/billing/seats', {
      seats: 3,
    });
    expect(added.statusCode, added.body).toBe(200);
    const order = added.json<{ invoice: { providerOrderId: string } }>().invoice
      .providerOrderId;
    // The plan ends (an admin ended it, say) while the invoice is open.
    await cipseqPrisma.subscription.update({
      where: { id: subscriptionId },
      data: { status: 'EXPIRED', endedAt: new Date() },
    });
    clearPaidPlanCache();

    lateInvoice = pay(invoiceByOrder(order));
    for (let i = 0; i < 2; i++) {
      const received = await webhook('invoice.paid', {
        invoice: { entity: lateInvoice },
      });
      expect(received.statusCode, received.body).toBe(200);
    }

    const listed = await asAdmin('GET', '/admin/billing/alerts');
    expect(listed.statusCode).toBe(200);
    const mine = listed
      .json<{ id: string; userId: string; detail: string }[]>()
      .filter(({ userId }) => userId === company.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      kind: 'UNSERVED_PAYMENT',
      detail: 'paid_after_end',
      providerPaymentId: lateInvoice.payment_id,
      amountMinor: lateInvoice.amount,
    });
    alertId = mine[0].id;
  });

  it('looks the payment up: captured, ours, not refunded', async () => {
    const looked = await asAdmin(
      'GET',
      `/admin/billing/payments/${lateInvoice.payment_id}`,
    );
    expect(looked.statusCode, looked.body).toBe(200);
    expect(looked.json()).toMatchObject({
      ours: true,
      userId: company.id,
      payment: { captured: true, refundedMinor: 0, method: 'upi' },
      invoice: { kind: 'SEATS', status: 'paid' },
      alerts: [{ id: alertId }],
      refunds: [],
    });
  });

  it("refunds only with a master's password, and never more than was paid", async () => {
    const refund = (fields: object) =>
      asAdmin('POST', '/admin/billing/refunds', {
        paymentId: lateInvoice.payment_id,
        reason: 'PAID_AFTER_END',
        alertId,
        approverEmail: master.email,
        password: TEST_PASSWORD,
        ...fields,
      });

    const wrong = await refund({ password: 'not-it' });
    expect(wrong.statusCode).toBe(403);
    const notMaster = await refund({ approverEmail: company.email });
    expect(notMaster.statusCode).toBe(403);
    const tooMuch = await refund({ amountMinor: lateInvoice.amount + 100 });
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.json()).toMatchObject({
      code: 'REFUND_EXCEEDS_PAYMENT',
      remainingMinor: lateInvoice.amount,
    });
    expect(refundCalls).toHaveLength(0);

    const made = await refund({ note: 'Plan had ended' });
    expect(made.statusCode, made.body).toBe(201);
    const row = made.json<{ id: string }>();
    expect(made.json()).toMatchObject({
      status: 'pending',
      amountMinor: lateInvoice.amount,
      source: 'GATEWAY',
      requestedByUserId: master.id,
    });
    expect(refundCalls).toEqual([
      expect.objectContaining({
        amount: lateInvoice.amount,
        speed: 'normal',
        receipt: row.id,
      }),
    ]);

    const alerts = await asAdmin('GET', '/admin/billing/alerts');
    expect(
      alerts.json<{ id: string }[]>().some(({ id }) => id === alertId),
    ).toBe(false);

    const again = await refund({});
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'REFUND_EXCEEDS_PAYMENT' });
  });

  it("settles the refund from Razorpay's webhook, and shows it on the invoice", async () => {
    const processed = { ...refunds[0], status: 'processed' };
    const received = await webhook('refund.processed', {
      refund: { entity: processed },
    });
    expect(received.statusCode, received.body).toBe(200);

    const listed = await call(company, 'GET', '/dashboard/billing/invoices');
    const seats = listed
      .json<{ kind: string; refundedMinor: number }[]>()
      .find(({ kind }) => kind === 'SEATS');
    expect(seats).toMatchObject({ refundedMinor: lateInvoice.amount });

    const customer = await asAdmin(
      'GET',
      `/admin/billing/customers?email=${encodeURIComponent(company.email)}`,
    );
    expect(customer.statusCode, customer.body).toBe(200);
    expect(customer.json()).toMatchObject({
      userId: company.id,
      companyName: 'E2E Recon Corp',
      refunds: [{ status: 'processed', providerRefundId: processed.id }],
      alerts: [{ id: alertId, resolution: 'REFUNDED' }],
    });
    const types = customer
      .json<{ paymentEvents: { type: string }[] }>()
      .paymentEvents.map(({ type }) => type);
    expect(types).toEqual(
      expect.arrayContaining(['invoice.paid', 'refund.processed']),
    );
  });

  it("records a refund made on Razorpay's dashboard", async () => {
    const first = [...invoices.values()].find(
      ({ status, id }) => status === 'paid' && id !== lateInvoice.id,
    )!;
    const received = await webhook('refund.created', {
      refund: {
        entity: {
          id: `rfnd_dash${stamp}`,
          payment_id: first.payment_id,
          amount: 100,
          currency: 'INR',
          status: 'pending',
          receipt: null,
          created_at: Math.floor(Date.now() / 1000),
        },
      },
    });
    expect(received.statusCode, received.body).toBe(200);
    const row = await cipseqPrisma.billingRefund.findUnique({
      where: { providerRefundId: `rfnd_dash${stamp}` },
      select: { source: true, userId: true, requestedByUserId: true },
    });
    expect(row).toEqual({
      source: 'PROVIDER_DASHBOARD',
      userId: company.id,
      requestedByUserId: null,
    });
  });
});
