import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import {
  clearPaidPlanCache,
  ensureFreePlan,
  FREE_PLAN_CODE,
  FREE_PLAN_OVERRIDE,
} from './../src/billing/paid-plan.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { setDebugWindow } from './../src/lib/debug-requests.js';
import { prisma } from './../src/lib/prisma.js';
import { redis } from './../src/lib/redis.js';
import { hashAdminKey } from './../src/master/admin-keys.js';
import { DEBUG_KEY } from './../src/master/debug-mode.js';
import { useMasterEmailsForTests } from './../src/master/master-accounts.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

interface AdminPlan {
  id: string;
  code: string;
  limits: Record<string, number | null>;
}

// Master accounts, the free plan and user profiles from the admin dashboard,
// against the .env.dev databases. Every row it creates is removed, and the
// free plan's values are put back.
describe('Admin dashboard: master accounts, the free plan, profiles (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const emails: string[] = [];
  const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
  let keyId: string;
  let master: SignedInUser;
  let free: SignedInUser;
  let freePlanId: string;
  let savedFree: Record<string, unknown>;
  const lifted = FREE_PLAN_OVERRIDE.limits;

  const signUp = async (name: string) => {
    const email = `e2e-admin-${name}-${stamp}@cipherion.test`;
    emails.push(email);
    return signUpVerified(app, `E2E ${name}`, email);
  };

  const admin = (
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1/admin${path}`,
      headers: { authorization: `Bearer ${key}` },
      payload,
    });

  const asUser = (
    user: SignedInUser,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: user.cookie },
      payload,
    });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    master = await signUp('master');
    free = await signUp('free');
    ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
      data: {
        name: `e2e admin dashboard ${stamp}`,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, 16),
        createdByUserId: master.id,
      },
      select: { id: true },
    }));

    // The free plan row, as main.ts makes it, and its values to put back.
    await ensureFreePlan();
    const row = await cipseqPrisma.billingPlan.findUniqueOrThrow({
      where: { code: FREE_PLAN_CODE },
    });
    freePlanId = row.id;
    savedFree = {
      name: row.name,
      description: row.description,
      sortOrder: row.sortOrder,
      maxProjects: row.maxProjects,
      maxGroupsPerProject: row.maxGroupsPerProject,
      maxPeoplePerGroup: row.maxPeoplePerGroup,
      maxDevices: row.maxDevices,
      maxEncryptionsPerMonth: row.maxEncryptionsPerMonth,
      maxDecryptionsPerMonth: row.maxDecryptionsPerMonth,
    };
  });

  afterAll(async () => {
    // Debug mode lives in the shared Redis: never left on.
    await redis.del(DEBUG_KEY);
    setDebugWindow(null);
    FREE_PLAN_OVERRIDE.limits = lifted;
    await cipseqPrisma.billingPlan.update({
      where: { id: freePlanId },
      data: savedFree,
    });
    clearPaidPlanCache();
    useMasterEmailsForTests([]);
    await prisma.masterAccount.deleteMany({
      where: { email: { in: emails } },
    });
    await cipseqPrisma.auditEvent.deleteMany({
      where: { userId: { in: [master.id, free.id] } },
    });
    await cipseqPrisma.device.deleteMany({ where: { userId: free.id } });
    await cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } });
    for (const email of emails) {
      await deleteTestUser(email);
    }
    await app.close();
  });

  describe('master accounts', () => {
    it('adds a master with an admin key, who gets master access at once, then removes it', async () => {
      // Not a master yet.
      expect((await asUser(master, 'GET', '/master/metrics')).statusCode).toBe(
        404,
      );

      const added = await admin('POST', '/masters', {
        email: master.email.toUpperCase(),
      });
      expect(added.statusCode, added.body).toBe(201);
      expect(added.json()).toMatchObject({
        email: master.email,
        accountId: master.id,
        verified: true,
        addedByUserId: master.id,
      });
      expect(
        (await admin('POST', '/masters', { email: master.email })).statusCode,
      ).toBe(409);

      const listed = await admin('GET', '/masters');
      expect(listed.statusCode).toBe(200);
      expect(listed.json<{ email: string }[]>()).toContainEqual(
        expect.objectContaining({ email: master.email }),
      );
      expect((await asUser(master, 'GET', '/master/metrics')).statusCode).toBe(
        200,
      );

      const removed = await admin(
        'DELETE',
        `/masters/${encodeURIComponent(master.email)}`,
      );
      expect(removed.statusCode, removed.body).toBe(204);
      expect((await asUser(master, 'GET', '/master/metrics')).statusCode).toBe(
        404,
      );
      expect(
        (await admin('DELETE', `/masters/${encodeURIComponent(master.email)}`))
          .statusCode,
      ).toBe(404);

      const audited = await cipseqPrisma.auditEvent.findMany({
        where: {
          userId: master.id,
          action: { in: ['master.added', 'master.removed'] },
        },
        orderBy: { createdAt: 'asc' },
        select: { action: true, metadata: true },
      });
      expect(audited.map(({ action }) => action)).toEqual([
        'master.added',
        'master.removed',
      ]);
      expect(audited[0].metadata).toMatchObject({
        email: master.email,
        keyId,
      });
    });

    it('refuses without a key, and an address that is not an email', async () => {
      const noKey = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/masters',
      });
      expect(noKey.statusCode).toBe(404);
      expect(
        (await admin('POST', '/masters', { email: 'not-an-email' })).statusCode,
      ).toBe(400);
    });
  });

  describe('the free plan', () => {
    beforeAll(() => {
      // The row, not the lifted limits.
      FREE_PLAN_OVERRIDE.limits = null;
      clearPaidPlanCache();
    });

    it('is listed and edited like any tier, and its new limit applies to free users', async () => {
      const plans = await admin('GET', '/billing/plans');
      expect(plans.statusCode).toBe(200);
      expect(plans.json<AdminPlan[]>()).toContainEqual(
        expect.objectContaining({ id: freePlanId, code: 'free' }),
      );

      const changed = await admin('PATCH', `/billing/plans/${freePlanId}`, {
        maxDevices: 0,
      });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(changed.json<AdminPlan>().limits.devices).toBe(0);

      const refused = await asUser(free, 'POST', '/cipseq/devices', {
        deviceId: `dvc_${randomBytes(32).toString('base64url')}`,
        publicKey: Buffer.alloc(1568, 7).toString('base64'),
        name: 'e2e device',
      });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json()).toMatchObject({
        code: 'PLAN_LIMIT_REACHED',
        limit: 'devices',
        max: 0,
      });

      const pricing = await app.inject({
        method: 'GET',
        url: '/api/v1/billing/plans',
      });
      expect(pricing.statusCode).toBe(200);
      expect(pricing.json<AdminPlan[]>()[0]).toMatchObject({
        code: 'free',
        prices: [],
        limits: { devices: 0 },
      });
    });

    it("can't be deactivated or given a price", async () => {
      const deactivate = await admin('PATCH', `/billing/plans/${freePlanId}`, {
        active: false,
      });
      expect(deactivate.statusCode).toBe(409);
      expect(deactivate.json()).toMatchObject({ code: 'FREE_PLAN_FIXED' });

      const price = await admin('POST', `/billing/plans/${freePlanId}/prices`, {
        period: 'MONTHLY',
        amountMinor: 10000,
      });
      expect(price.statusCode).toBe(409);
      expect(price.json()).toMatchObject({ code: 'FREE_PLAN_FIXED' });
    });
  });

  describe('user list', () => {
    interface Page {
      users: {
        id: string;
        email: string;
        master: boolean;
        plan: { code: string };
      }[];
      nextCursor: string | null;
      total: number | null;
    }
    const list = async (params: Record<string, string>) => {
      const response = await admin(
        'GET',
        `/users?${new URLSearchParams({ q: String(stamp), ...params })}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      return response.json<Page>();
    };

    it('pages through users with a cursor, searches and filters, for an admin key only', async () => {
      // Only this file's users have the stamp in their email.
      const first = await list({ limit: '1', sort: 'email', order: 'asc' });
      expect(first.total).toBe(2);
      expect(first.users.map(({ email }) => email)).toEqual([free.email]);
      expect(first.nextCursor).not.toBeNull();
      const second = await list({
        limit: '1',
        sort: 'email',
        order: 'asc',
        cursor: first.nextCursor!,
      });
      expect(second.total).toBeNull();
      expect(second.users.map(({ email }) => email)).toEqual([master.email]);
      expect(second.nextCursor).toBeNull();

      // A cursor only continues the sort it came from.
      expect(
        (
          await admin(
            'GET',
            `/users?${new URLSearchParams({ sort: 'name', cursor: first.nextCursor! })}`,
          )
        ).statusCode,
      ).toBe(400);

      useMasterEmailsForTests([master.email]);
      const masters = await list({ plan: 'master' });
      expect(masters.users).toMatchObject([
        { id: master.id, master: true, plan: { code: 'master' } },
      ]);
      const frees = await list({ plan: 'free', verified: 'true' });
      expect(frees.users).toMatchObject([
        { id: free.id, master: false, plan: { code: 'free' } },
      ]);
      useMasterEmailsForTests([]);

      expect((await list({ accountType: 'COMPANY' })).users).toEqual([]);
      expect((await list({ q: free.id })).users).toMatchObject([
        { id: free.id },
      ]);
      expect((await list({ q: '%' })).total).toBe(0);
      expect((await admin('GET', '/users?limit=101')).statusCode).toBe(400);
      // Only an admin key: there's no master route for it.
      useMasterEmailsForTests([master.email]);
      expect((await asUser(master, 'GET', '/master/users')).statusCode).toBe(
        404,
      );
      useMasterEmailsForTests([]);
    });
  });

  describe('user profiles', () => {
    it("opens a user's profile with an admin key only", async () => {
      const byKey = await admin('GET', `/users/${free.id}`);
      expect(byKey.statusCode, byKey.body).toBe(200);
      const profile = byKey.json<Record<string, unknown>>();
      expect(profile).toMatchObject({
        id: free.id,
        email: free.email,
        master: false,
        limits: { plan: { code: 'free' } },
        billing: { subscription: null },
        cipseq: { projects: [], groups: [] },
      });
      expect(JSON.stringify(profile)).not.toMatch(/phone/i);

      expect((await admin('GET', '/users/nobody')).statusCode).toBe(404);

      // The master route is gone, for masters too.
      useMasterEmailsForTests([master.email]);
      expect(
        (await asUser(master, 'GET', `/master/users/${free.id}`)).statusCode,
      ).toBe(404);
      useMasterEmailsForTests([]);
    });
  });

  describe('debug mode', () => {
    it('prints every request while an admin key has it on, then stops', async () => {
      const log = vi.spyOn(Logger.prototype, 'log');
      const printed = () =>
        log.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith('MAIN '));
      try {
        // Only an admin key: the master route is gone, for masters too.
        useMasterEmailsForTests([master.email]);
        expect(
          (
            await asUser(master, 'PUT', '/master/debug', {
              enabled: true,
              minutes: 1,
            })
          ).statusCode,
        ).toBe(404);
        useMasterEmailsForTests([]);
        const on = await admin('PUT', '/debug', { enabled: true, minutes: 1 });
        expect(on.statusCode, on.body).toBe(200);
        expect(on.json()).toMatchObject({
          enabled: true,
          enabledByUserId: master.id,
          enabledWithKeyId: keyId,
        });

        log.mockClear();
        await admin('GET', `/users/${free.id}`);
        await admin('DELETE', `/masters/${encodeURIComponent(free.email)}`);
        expect(printed()).toEqual([
          expect.stringMatching(
            new RegExp(
              `^MAIN GET /api/v1/admin/users/${free.id} 200 [0-9]+ms key=${keyId}$`,
            ),
          ),
          expect.stringMatching(
            new RegExp(
              `^MAIN DELETE /api/v1/admin/masters/:email 404 [0-9]+ms key=${keyId}$`,
            ),
          ),
        ]);
        expect(printed().join()).not.toContain(free.email);

        const state = await admin('GET', '/debug');
        expect(state.json()).toMatchObject({ enabled: true });
        expect(
          (await admin('PUT', '/debug', { enabled: true, minutes: 61 }))
            .statusCode,
        ).toBe(400);

        const off = await admin('PUT', '/debug', { enabled: false });
        expect(off.statusCode, off.body).toBe(200);
        expect(off.json()).toMatchObject({ enabled: false, until: null });
        expect(await redis.get(DEBUG_KEY)).toBeNull();

        log.mockClear();
        await admin('GET', '/debug');
        expect(printed()).toEqual([]);

        const actions = await cipseqPrisma.auditEvent.findMany({
          where: { userId: master.id, action: { startsWith: 'debug.' } },
          orderBy: { createdAt: 'asc' },
          select: { action: true, metadata: true },
        });
        expect(actions).toMatchObject([
          { action: 'debug.enabled', metadata: { keyId } },
          { action: 'debug.disabled', metadata: { keyId } },
        ]);
      } finally {
        log.mockRestore();
        useMasterEmailsForTests([]);
      }
    });
  });
});
