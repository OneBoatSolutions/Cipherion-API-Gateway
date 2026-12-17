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
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

const KEY_ID = 'rzp_test_e2ebilling';
const PHONE = '+919876543210';
const KEY_SECRET = 'e2e-key-secret';
const WEBHOOK_SECRET = 'e2e-webhook-secret';
const DAY_S = 86_400;

interface FakeSubscription {
  id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
}

// Paid tiers and subscriptions against the .env.dev databases, with Razorpay's
// API replaced by an in-memory fake and its webhooks signed with a test secret.
// Every row made here is removed after, because the dev database is shared.
describe('Billing (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const code = `e2e-${stamp}`;
  const emails: string[] = [];
  const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
  let keyId: string;
  let owner: SignedInUser;
  let user: SignedInUser;
  let planId: string;
  let priceId: string;
  let providerSubscriptionId: string;

  // The fake Razorpay.
  const subscriptions = new Map<string, FakeSubscription>();
  const calls: { method: string; path: string; body?: unknown }[] = [];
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
    // razorpay.ts always sends a JSON string.
    const body: unknown =
      typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    counter += 1;
    if (method === 'POST' && path === '/plans') {
      return reply({ id: `plan_e2e${stamp}${counter}` });
    }
    if (method === 'POST' && path === '/customers') {
      return reply({ id: `cust_e2e${stamp}${counter}` });
    }
    if (method === 'POST' && path === '/subscriptions') {
      const subscription = {
        id: `sub_e2e${stamp}${counter}`,
        status: 'created',
        current_start: null,
        current_end: null,
        ended_at: null,
      };
      subscriptions.set(subscription.id, subscription);
      return reply(subscription);
    }
    const match = /^\/subscriptions\/([^/]+)(\/cancel)?$/.exec(path);
    const found = match && subscriptions.get(match[1]);
    if (found) {
      if (
        match[2] &&
        !(body as { cancel_at_cycle_end: number }).cancel_at_cycle_end
      ) {
        found.status = 'cancelled';
      }
      return reply(found);
    }
    return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400);
  };

  const asUser = (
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
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${key}` },
      payload,
    });

  const webhook = (
    event: string,
    payload: object,
    {
      eventId = `evt_${randomBytes(6).toString('hex')}`,
      createdAt = Math.floor(Date.now() / 1000),
      secret = WEBHOOK_SECRET,
    } = {},
  ) => {
    const raw = JSON.stringify({
      entity: 'event',
      event,
      payload,
      created_at: createdAt,
    });
    return app.inject({
      method: 'POST',
      url: '/api/v1/billing/webhooks/razorpay',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': createHmac('sha256', secret)
          .update(raw)
          .digest('hex'),
        'x-razorpay-event-id': eventId,
      },
      payload: raw,
    });
  };

  const planOf = async (who: SignedInUser) => {
    const response = await asUser(who, 'GET', '/workspace');
    expect(response.statusCode).toBe(200);
    return response.json<{
      account: {
        limits: {
          plan: { code: string; status: string | null };
          projects: { max: number | null };
        };
      };
    }>().account.limits;
  };

  const LIMITS = {
    maxProjects: 0,
    maxGroupsPerProject: 10,
    maxPeoplePerGroup: 25,
    maxDevices: null,
    maxEncryptionsPerMonth: null,
    maxDecryptionsPerMonth: null,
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

    const signUp = async (name: string) => {
      const email = `e2e-billing-${name}-${stamp}@cipherion.test`;
      emails.push(email);
      return signUpVerified(app, `E2E ${name}`, email);
    };
    owner = await signUp('owner');
    user = await signUp('user');
    ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
      data: {
        name: `e2e billing ${stamp}`,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, 16),
        createdByUserId: owner.id,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    const userIds = [owner.id, user.id];
    const subscriptionRows = await cipseqPrisma.subscription.findMany({
      where: { userId: { in: userIds } },
      select: { id: true, providerSubscriptionId: true },
    });
    await cipseqPrisma.billingInvoice.deleteMany({
      where: { userId: { in: userIds } },
    });
    await cipseqPrisma.paymentEvent.deleteMany({
      where: {
        subscriptionId: {
          in: subscriptionRows.flatMap((row) =>
            row.providerSubscriptionId ? [row.providerSubscriptionId] : [],
          ),
        },
      },
    });
    await cipseqPrisma.subscription.deleteMany({
      where: { userId: { in: userIds } },
    });
    await cipseqPrisma.billingCustomer.deleteMany({
      where: { userId: { in: userIds } },
    });
    if (planId) {
      await cipseqPrisma.billingPrice.deleteMany({ where: { planId } });
      await cipseqPrisma.billingPlan.deleteMany({ where: { id: planId } });
    }
    await cipseqPrisma.auditEvent.deleteMany({
      where: { userId: { in: userIds } },
    });
    await cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } });
    for (const email of emails) {
      await deleteTestUser(email);
    }
    clearPaidPlanCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await app.close();
  });

  it('lets an admin key create a tier and a price, and nobody else', async () => {
    const noKey = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/billing/plans',
    });
    expect(noKey.statusCode).toBe(404);
    expect((await asUser(user, 'GET', '/admin/billing/plans')).statusCode).toBe(
      404,
    );

    // Every limit must be sent, so a forgotten one never means unlimited.
    const { maxDevices: _, ...missing } = LIMITS;
    const incomplete = await asAdmin('POST', '/admin/billing/plans', {
      code,
      name: 'E2E Pro',
      ...missing,
    });
    expect(incomplete.statusCode).toBe(400);
    const reserved = await asAdmin('POST', '/admin/billing/plans', {
      code: 'free',
      name: 'Free',
      ...LIMITS,
    });
    expect(reserved.statusCode).toBe(400);

    const created = await asAdmin('POST', '/admin/billing/plans', {
      code,
      name: 'E2E Pro',
      ...LIMITS,
    });
    expect(created.statusCode).toBe(201);
    const plan = created.json<{ id: string; limits: object; prices: [] }>();
    planId = plan.id;
    expect(plan.limits).toEqual({
      projects: 0,
      groupsPerProject: 10,
      peoplePerGroup: 25,
      devices: null,
      encryptionsPerMonth: null,
      decryptionsPerMonth: null,
    });

    const again = await asAdmin('POST', '/admin/billing/plans', {
      code,
      name: 'Again',
      ...LIMITS,
    });
    expect(again.statusCode).toBe(409);

    // Not offered until it has a price.
    const before = await app.inject({
      method: 'GET',
      url: '/api/v1/billing/plans',
    });
    expect(
      before.json<{ code: string }[]>().some((row) => row.code === code),
    ).toBe(false);

    const priced = await asAdmin(
      'POST',
      `/admin/billing/plans/${planId}/prices`,
      { period: 'MONTHLY', amountMinor: 99_900 },
    );
    expect(priced.statusCode).toBe(201);
    const [price] = priced.json<{
      prices: { id: string; providerPlanId: string; amountMinor: number }[];
    }>().prices;
    priceId = price.id;
    expect(price).toMatchObject({ amountMinor: 99_900 });
    expect(price.providerPlanId).toMatch(/^plan_e2e/);
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/plans',
      body: {
        period: 'monthly',
        interval: 1,
        item: { name: 'E2E Pro (monthly)', amount: 99_900, currency: 'INR' },
      },
    });

    const offered = await app.inject({
      method: 'GET',
      url: '/api/v1/billing/plans',
    });
    expect(offered.statusCode).toBe(200);
    expect(
      offered
        .json<{ code: string; prices: { id: string }[] }[]>()
        .find((row) => row.code === code),
    ).toMatchObject({ name: 'E2E Pro', prices: [{ id: priceId }] });

    const audited = await cipseqPrisma.auditEvent.findMany({
      where: { userId: owner.id, action: { startsWith: 'billing.' } },
      orderBy: { createdAt: 'asc' },
      select: { action: true, metadata: true },
    });
    expect(audited.map(({ action }) => action)).toEqual([
      'billing.plan_created',
      'billing.price_created',
    ]);
    expect(audited[1].metadata).toMatchObject({ planId, priceId, keyId });
  });

  it('needs the account type and billing details before checkout', async () => {
    const summary = await asUser(user, 'GET', '/dashboard/billing');
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      available: true,
      plan: { code: 'free', status: null },
      subscription: null,
      details: null,
    });

    const noType = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      {
        priceId,
      },
    );
    expect(noType.statusCode).toBe(409);
    expect(noType.json()).toMatchObject({ code: 'ACCOUNT_TYPE_REQUIRED' });

    const typed = await asUser(user, 'PUT', '/dashboard/account-type', {
      accountType: 'INDIVIDUAL',
    });
    expect(typed.statusCode).toBe(200);

    // The free plan needs no phone number; paying for one does.
    const noPhone = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(noPhone.statusCode).toBe(409);
    expect(noPhone.json()).toMatchObject({ code: 'PHONE_REQUIRED' });
    const noPhoneDetails = await asUser(
      user,
      'PUT',
      '/dashboard/billing/details',
      { billingState: '27' },
    );
    expect(noPhoneDetails.statusCode).toBe(409);
    expect(noPhoneDetails.json()).toMatchObject({ code: 'PHONE_REQUIRED' });

    const badPhone = await asUser(user, 'PATCH', '/dashboard/profile', {
      phoneNumber: '98765 43210',
    });
    expect(badPhone.statusCode).toBe(400);
    const phone = await asUser(user, 'PATCH', '/dashboard/profile', {
      phoneNumber: PHONE,
    });
    expect(phone.statusCode).toBe(200);
    expect(phone.json()).toMatchObject({ phoneNumber: PHONE });

    const noDetails = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(noDetails.json()).toMatchObject({
      code: 'BILLING_DETAILS_REQUIRED',
    });

    const mismatch = await asUser(user, 'PUT', '/dashboard/billing/details', {
      gstin: '29AAPFU0939F1ZV',
      billingState: '27',
    });
    expect(mismatch.statusCode).toBe(400);
    const details = await asUser(user, 'PUT', '/dashboard/billing/details', {
      gstin: '27AAPFU0939F1ZV',
      billingState: '27',
    });
    expect(details.statusCode).toBe(200);
    expect(details.json()).toMatchObject({
      gstin: '27AAPFU0939F1ZV',
      billingState: '27',
    });
  });

  it('starts a checkout, and gives the tier only once Razorpay says it is paid', async () => {
    const checkout = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(checkout.statusCode).toBe(200);
    const body = checkout.json<{
      subscriptionId: string;
      providerSubscriptionId: string;
    }>();
    providerSubscriptionId = body.providerSubscriptionId;
    expect(body).toMatchObject({
      provider: 'RAZORPAY',
      keyId: KEY_ID,
      planName: 'E2E Pro',
      period: 'MONTHLY',
      amountMinor: 99_900,
      currency: 'INR',
      prefill: { name: 'E2E user', contact: PHONE },
    });

    // Opening checkout again for the same price reuses it.
    const reopened = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(reopened.json()).toMatchObject({
      subscriptionId: body.subscriptionId,
    });
    expect((await planOf(user)).plan.code).toBe('free');

    const forged = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions/verify',
      {
        razorpay_payment_id: 'pay_e2e1',
        razorpay_subscription_id: providerSubscriptionId,
        razorpay_signature: createHmac('sha256', 'not-the-secret')
          .update(`pay_e2e1|${providerSubscriptionId}`)
          .digest('hex'),
      },
    );
    expect(forged.statusCode).toBe(400);

    // Paid: Razorpay now says it's active.
    const now = Math.floor(Date.now() / 1000);
    Object.assign(subscriptions.get(providerSubscriptionId)!, {
      status: 'active',
      current_start: now,
      current_end: now + 30 * DAY_S,
    });
    const verified = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions/verify',
      {
        razorpay_payment_id: 'pay_e2e1',
        razorpay_subscription_id: providerSubscriptionId,
        razorpay_signature: createHmac('sha256', KEY_SECRET)
          .update(`pay_e2e1|${providerSubscriptionId}`)
          .digest('hex'),
      },
    );
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({
      plan: { code, status: 'ACTIVE', cancelAtPeriodEnd: false },
      subscription: { status: 'ACTIVE', planCode: code },
    });

    // The tier's limits apply: it allows no project, unlike the lifted free plan.
    const limits = await planOf(user);
    expect(limits.plan).toMatchObject({ code, status: 'ACTIVE' });
    expect(limits.projects.max).toBe(0);
    const project = await asUser(user, 'POST', '/cipseq/projects', {
      name: 'Refused',
      description: 'Over the tier limit',
    });
    expect(project.statusCode).toBe(403);
    expect(project.json()).toMatchObject({
      code: 'PLAN_LIMIT_REACHED',
      message: 'The E2E Pro plan allows 0 projects',
    });

    // A limit change applies at once.
    const changed = await asAdmin('PATCH', `/admin/billing/plans/${planId}`, {
      maxProjects: null,
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ activeSubscribers: 1 });
    expect((await planOf(user)).projects.max).toBeNull();

    const second = await asUser(
      user,
      'POST',
      '/dashboard/billing/subscriptions',
      { priceId },
    );
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'SUBSCRIPTION_EXISTS' });
  });

  it('takes signed webhooks once, and ignores forged or older ones', async () => {
    const subscription = subscriptions.get(providerSubscriptionId)!;
    const forged = await webhook(
      'subscription.halted',
      { subscription: { entity: { ...subscription, status: 'halted' } } },
      { secret: 'wrong' },
    );
    expect(forged.statusCode).toBe(400);

    const invoice = {
      id: `inv_e2e${stamp}`,
      subscription_id: providerSubscriptionId,
      payment_id: 'pay_e2e1',
      status: 'paid',
      amount: 99_900,
      amount_paid: 99_900,
      tax_amount: 15_239,
      currency: 'INR',
      billing_start: subscription.current_start,
      billing_end: subscription.current_end,
      short_url: 'https://rzp.io/i/e2e',
      paid_at: subscription.current_start,
    };
    const eventId = `evt_e2e${stamp}`;
    const paid = await webhook(
      'invoice.paid',
      { invoice: { entity: invoice } },
      {
        eventId,
      },
    );
    expect(paid.statusCode).toBe(200);
    const repeated = await webhook(
      'invoice.paid',
      { invoice: { entity: { ...invoice, amount_paid: 1 } } },
      { eventId },
    );
    expect(repeated.statusCode).toBe(200);

    const invoices = await asUser(user, 'GET', '/dashboard/billing/invoices');
    expect(invoices.json()).toEqual([
      expect.objectContaining({
        amountMinor: 99_900,
        taxMinor: 15_239,
        invoiceUrl: 'https://rzp.io/i/e2e',
      }),
    ]);

    // From before the state stored at checkout: ignored.
    const late = await webhook(
      'subscription.pending',
      { subscription: { entity: { ...subscription, status: 'pending' } } },
      { createdAt: Math.floor(Date.now() / 1000) - 3600 },
    );
    expect(late.statusCode).toBe(200);
    expect((await planOf(user)).plan.status).toBe('ACTIVE');
  });

  it('cancels at the end of the period, then the free plan applies', async () => {
    const cancelled = await asUser(user, 'POST', '/dashboard/billing/cancel');
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({
      plan: { code, cancelAtPeriodEnd: true },
      subscription: { status: 'ACTIVE', cancelAtPeriodEnd: true },
    });
    expect(calls.at(-1)).toMatchObject({
      path: `/subscriptions/${providerSubscriptionId}/cancel`,
      body: { cancel_at_cycle_end: 1 },
    });
    // Still the tier until the period ends.
    expect((await planOf(user)).plan.code).toBe(code);
    const again = await asUser(user, 'POST', '/dashboard/billing/cancel');
    expect(again.statusCode).toBe(200);

    // Razorpay ends it when the period is over.
    const now = Math.floor(Date.now() / 1000);
    const ended = await webhook(
      'subscription.cancelled',
      {
        subscription: {
          entity: {
            ...subscriptions.get(providerSubscriptionId)!,
            status: 'cancelled',
            current_start: now - 30 * DAY_S,
            current_end: now - 60,
            ended_at: now - 60,
          },
        },
      },
      { createdAt: now + 1 },
    );
    expect(ended.statusCode).toBe(200);
    const limits = await planOf(user);
    expect(limits.plan).toMatchObject({ code: 'free', status: null });

    const audited = await cipseqPrisma.auditEvent.findMany({
      where: { userId: user.id, action: { startsWith: 'subscription.' } },
      orderBy: { createdAt: 'asc' },
      select: { action: true, metadata: true },
    });
    expect(audited.map(({ action }) => action)).toEqual([
      'subscription.created',
      'subscription.status_changed',
      'subscription.cancel_requested',
      'subscription.status_changed',
    ]);
    expect(audited[3].metadata).toMatchObject({
      from: 'ACTIVE',
      to: 'CANCELLED',
      source: 'webhook',
    });
  });

  it('answers 503 when Razorpay is not configured', async () => {
    vi.stubEnv('RAZORPAY_KEY_SECRET', '');
    try {
      const summary = await asUser(user, 'GET', '/dashboard/billing');
      expect(summary.json()).toMatchObject({ available: false });
      const refused = await asUser(
        user,
        'POST',
        '/dashboard/billing/subscriptions',
        { priceId },
      );
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: 'BILLING_UNAVAILABLE' });
    } finally {
      vi.stubEnv('RAZORPAY_KEY_SECRET', KEY_SECRET);
    }
  });
});
