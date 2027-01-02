import { createHmac, randomBytes } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { runInvoiceRenewals } from './../src/billing/company-billing.js';
import { clearPaidPlanCache } from './../src/billing/paid-plan.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { hashAdminKey } from './../src/master/admin-keys.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

const KEY_ID = 'rzp_test_e2ecompany';
const KEY_SECRET = 'e2e-key-secret';
const WEBHOOK_SECRET = 'e2e-webhook-secret';
const PHONE = '+919876543210';
const PASSPHRASE = 'correct horse battery staple';
const DAY_MS = 86_400_000;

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
  quantity: number;
}

interface Limits {
  plan: { code: string; status: string | null };
  seats: { max: number; used: number } | null;
}

// Company plans paid by invoice, against the .env.dev databases and the local
// KMS, with Razorpay's Invoices API replaced by an in-memory fake. Every row
// made here is removed after, because the dev database is shared.
describe('Company billing (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const code = `e2e-co-${stamp}`;
  const emails: string[] = [];
  const userIds: string[] = [];
  const projectIds: string[] = [];
  const eventIds: string[] = [];
  const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
  let keyId: string;
  let master: SignedInUser;
  let company: SignedInUser;
  let priceId: string;
  let subscriptionId: string;
  let projectId: string;
  let groupId: string;

  // The fake Razorpay.
  const invoices = new Map<string, FakeInvoice>();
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
        quantity: line.quantity,
      };
      invoices.set(invoice.id, invoice);
      return reply(invoice);
    }
    const match = /^\/invoices\/([^/]+)(\/cancel)?$/.exec(path);
    const found = match && invoices.get(match[1]);
    if (found) {
      if (match[2]) {
        found.status = 'cancelled';
      }
      return reply(found);
    }
    return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400);
  };
  // What a customer paying in Checkout does to the fake.
  const pay = (invoice: FakeInvoice) => {
    invoice.status = 'paid';
    invoice.amount_paid = invoice.amount;
    invoice.payment_id = `pay_${randomBytes(6).toString('hex')}`;
    invoice.paid_at = Math.floor(Date.now() / 1000);
    return invoice;
  };
  const invoiceByOrder = (orderId: string) =>
    [...invoices.values()].find((invoice) => invoice.order_id === orderId)!;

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
  const webhook = (event: string, entity: FakeInvoice) => {
    const eventId = `evt_${randomBytes(6).toString('hex')}`;
    eventIds.push(eventId);
    const raw = JSON.stringify({
      entity: 'event',
      event,
      payload: { invoice: { entity } },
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
  const limitsOf = async (who: SignedInUser) => {
    const response = await call(who, 'GET', '/workspace');
    expect(response.statusCode).toBe(200);
    return response.json<{ account: { limits: Limits } }>().account.limits;
  };
  const invite = (email: string) =>
    call(
      company,
      'POST',
      `/cipseq/projects/${projectId}/groups/${groupId}/invitations`,
      { email },
    );
  const signUp = async (name: string) => {
    const email = `e2e-company-${name}-${stamp}@cipherion.test`;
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

    master = await signUp('key-owner');
    company = await signUp('admin');
    ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
      data: {
        name: `e2e company billing ${stamp}`,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, 16),
        createdByUserId: master.id,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    const subscriptions = await cipseqPrisma.subscription.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });
    const subscriptionIds = subscriptions.map(({ id }) => id);
    const inProjects = { projectId: { in: projectIds } };
    await cipseqPrisma.$transaction([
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
        where: { OR: [inProjects, { userId: { in: userIds } }] },
      }),
      cipseqPrisma.groupInvitation.deleteMany({ where: { group: inProjects } }),
      cipseqPrisma.groupMember.deleteMany({ where: { group: inProjects } }),
      cipseqPrisma.groupKeyVersion.deleteMany({ where: { group: inProjects } }),
      cipseqPrisma.groupKeys.deleteMany({ where: { group: inProjects } }),
      cipseqPrisma.group.deleteMany({ where: inProjects }),
      cipseqPrisma.projectKeyVersion.deleteMany({ where: inProjects }),
      cipseqPrisma.projectKeys.deleteMany({ where: inProjects }),
      cipseqPrisma.project.deleteMany({ where: { id: { in: projectIds } } }),
      cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } }),
    ]);
    for (const email of emails) {
      await deleteTestUser(email);
    }
    clearPaidPlanCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await app.close();
  });

  it('lets an admin key create a company tier, priced per seat and paid by invoice', async () => {
    const created = await asAdmin('POST', '/admin/billing/plans', {
      code,
      name: 'E2E Business',
      accountType: 'COMPANY',
      maxProjects: 5,
      maxGroupsPerProject: 10,
      maxPeoplePerGroup: null,
      maxDevices: null,
      maxEncryptionsPerMonth: null,
      maxDecryptionsPerMonth: null,
    });
    expect(created.statusCode, created.body).toBe(201);
    const { id: planId } = created.json<{ id: string }>();

    const priced = await asAdmin(
      'POST',
      `/admin/billing/plans/${planId}/prices`,
      { period: 'MONTHLY', amountMinor: 9_900 },
    );
    expect(priced.statusCode, priced.body).toBe(201);
    const [price] = priced.json<{
      prices: { id: string; collection: string; providerPlanId: unknown }[];
    }>().prices;
    expect(price).toMatchObject({
      collection: 'INVOICE',
      providerPlanId: null,
    });
    priceId = price.id;
    // Nothing is created on Razorpay for an invoice price.
    expect(counter).toBe(0);
  });

  it('sets up the company account for paying', async () => {
    const typed = await call(company, 'PUT', '/dashboard/account-type', {
      accountType: 'COMPANY',
      companyName: 'E2E Corp',
    });
    expect(typed.statusCode, typed.body).toBe(200);
    expect(
      (
        await call(company, 'PATCH', '/dashboard/profile', {
          phoneNumber: PHONE,
        })
      ).statusCode,
    ).toBe(200);
    const details = await call(company, 'PUT', '/dashboard/billing/details', {
      billingState: '27',
    });
    expect(details.statusCode, details.body).toBe(200);

    const created = await call(company, 'POST', '/cipseq/projects', {
      name: 'Payments',
      description: 'e2e',
    });
    expect(created.statusCode, created.body).toBe(201);
    projectId = created.json<{ id: string }>().id;
    projectIds.push(projectId);
    const initialized = await call(
      company,
      'POST',
      `/cipseq/projects/${projectId}/initialize`,
      { passphrase: PASSPHRASE },
    );
    expect(initialized.statusCode, initialized.body).toBe(200);
    const group = await call(
      company,
      'POST',
      `/cipseq/projects/${projectId}/groups`,
      { name: 'Finance', description: 'e2e', passphrase: PASSPHRASE },
    );
    expect(group.statusCode, group.body).toBe(201);
    groupId = group.json<{ id: string }>().id;
  });

  it('subscribes for 2 seats, and gets them only once the invoice is paid', async () => {
    const noSeats = await call(
      company,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(noSeats.statusCode, noSeats.body).toBe(400);

    const checkout = await call(
      company,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId, seats: 2 },
    );
    expect(checkout.statusCode, checkout.body).toBe(200);
    const body = checkout.json<{
      subscriptionId: string;
      collection: string;
      seats: number;
      amountMinor: number;
      keyId: string;
      invoice: { providerOrderId: string; status: string };
    }>();
    subscriptionId = body.subscriptionId;
    expect(body).toMatchObject({
      collection: 'INVOICE',
      seats: 2,
      amountMinor: 19_800,
      keyId: KEY_ID,
      invoice: { status: 'issued' },
    });
    expect((await limitsOf(company)).plan.code).toBe('free');

    // Paid in Checkout; Razorpay's webhook says so.
    const invoice = pay(invoiceByOrder(body.invoice.providerOrderId));
    expect((await webhook('invoice.paid', invoice)).statusCode).toBe(200);
    clearPaidPlanCache();

    const limits = await limitsOf(company);
    expect(limits.plan).toMatchObject({ code, status: 'ACTIVE' });
    expect(limits.seats).toEqual({ max: 2, used: 1 });
    // The same event again changes nothing.
    expect((await webhook('invoice.paid', invoice)).statusCode).toBe(200);
  });

  it('refuses a person past the paid seats', async () => {
    const first = await invite(`e2e-company-a-${stamp}@cipherion.test`);
    expect(first.statusCode, first.body).toBe(201);
    const second = await invite(`e2e-company-b-${stamp}@cipherion.test`);
    expect(second.statusCode, second.body).toBe(403);
    expect(second.json()).toMatchObject({
      code: 'PLAN_LIMIT_REACHED',
      limit: 'seats',
      max: 2,
    });
  });

  it('adds a seat for the rest of the period, once its invoice is paid', async () => {
    const added = await call(company, 'POST', '/dashboard/billing/seats', {
      seats: 3,
    });
    expect(added.statusCode, added.body).toBe(200);
    const { invoice } = added.json<{
      invoice: { kind: string; seats: number; providerOrderId: string };
    }>();
    expect(invoice).toMatchObject({ kind: 'SEATS', seats: 3 });
    expect((await limitsOf(company)).seats?.max).toBe(2);

    const paid = pay(invoiceByOrder(invoice.providerOrderId));
    const forged = await call(
      company,
      'POST',
      '/dashboard/billing/invoices/verify',
      {
        razorpay_payment_id: paid.payment_id,
        razorpay_order_id: paid.order_id,
        razorpay_signature: 'f'.repeat(64),
      },
    );
    expect(forged.statusCode).toBe(400);
    const verified = await call(
      company,
      'POST',
      '/dashboard/billing/invoices/verify',
      {
        razorpay_payment_id: paid.payment_id,
        razorpay_order_id: paid.order_id,
        razorpay_signature: createHmac('sha256', KEY_SECRET)
          .update(`${paid.order_id}|${paid.payment_id}`)
          .digest('hex'),
      },
    );
    expect(verified.statusCode, verified.body).toBe(200);

    expect((await limitsOf(company)).seats).toEqual({ max: 3, used: 2 });
    const third = await invite(`e2e-company-b-${stamp}@cipherion.test`);
    expect(third.statusCode, third.body).toBe(201);
  });

  it('lowers seats only from the next period, and not below those in use', async () => {
    const tooFew = await call(company, 'POST', '/dashboard/billing/seats', {
      seats: 2,
    });
    expect(tooFew.statusCode).toBe(409);
    expect(tooFew.json()).toMatchObject({ code: 'SEATS_IN_USE', seatsUsed: 3 });

    // Cancelling an invitation frees its seat.
    const open = await cipseqPrisma.groupInvitation.findFirstOrThrow({
      where: {
        groupId,
        status: { in: ['PENDING_APPROVAL', 'PENDING_ACCEPTANCE'] },
      },
      select: { id: true },
    });
    const cancelled = await call(
      company,
      'POST',
      `/cipseq/projects/${projectId}/groups/${groupId}/invitations/${open.id}/cancel`,
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);

    const lowered = await call(company, 'POST', '/dashboard/billing/seats', {
      seats: 2,
    });
    expect(lowered.statusCode, lowered.body).toBe(200);
    expect(lowered.json()).toMatchObject({
      invoice: null,
      billing: { subscription: { seats: 3, nextSeats: 2 } },
    });
  });

  it("issues the next period's invoice for the lower count, once", async () => {
    const { currentPeriodEnd } =
      await cipseqPrisma.subscription.findUniqueOrThrow({
        where: { id: subscriptionId },
        select: { currentPeriodEnd: true },
      });
    const soon = new Date(currentPeriodEnd!.getTime() - DAY_MS);

    await runInvoiceRenewals(soon);
    await runInvoiceRenewals(soon);

    const renewals = await cipseqPrisma.billingInvoice.findMany({
      where: { subscriptionId, kind: 'PERIOD', periodStart: currentPeriodEnd },
      select: { seats: true, status: true, amountMinor: true },
    });
    expect(renewals).toEqual([
      { seats: 2, status: 'issued', amountMinor: 19_800n },
    ]);
  });

  it('shows the plan to the admin key, which can set payment terms', async () => {
    const listed = await asAdmin('GET', '/admin/billing/company-subscriptions');
    expect(listed.statusCode).toBe(200);
    expect(
      listed.json<{ id: string }[]>().find((row) => row.id === subscriptionId),
    ).toMatchObject({
      companyName: 'E2E Corp',
      seats: 3,
      nextSeats: 2,
      seatsUsed: 2,
      paymentTermsDays: 0,
      unpaidInvoices: [{ kind: 'PERIOD', seats: 2 }],
    });

    const terms = await asAdmin(
      'PATCH',
      `/admin/billing/company-subscriptions/${subscriptionId}`,
      { paymentTermsDays: 15 },
    );
    expect(terms.statusCode, terms.body).toBe(200);
    expect(terms.json()).toMatchObject({ paymentTermsDays: 15 });
    const audited = await cipseqPrisma.auditEvent.findFirst({
      where: { userId: master.id, action: 'billing.payment_terms_changed' },
      select: { metadata: true },
    });
    expect(audited?.metadata).toMatchObject({
      subscriptionId,
      from: 0,
      to: 15,
      keyId,
    });
  });
});
