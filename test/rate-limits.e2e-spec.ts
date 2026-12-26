import { randomBytes } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { LIFT_KEY } from './../src/admin/rate-limit-switch.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { setLiftWindow } from './../src/lib/limits-lifted.js';
import { RATE_LIMIT_DEFAULTS, RATE_LIMITS } from './../src/lib/rate-limit.js';
import { redis } from './../src/lib/redis.js';
import { hashAdminKey } from './../src/master/admin-keys.js';
import { uniqueClientIp } from './helpers/client-ip.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

// The per-user write limit and the per-IP limit at their defaults (setup-e2e.ts
// lifts them for every other file). Counts live in Redis and other files run at
// the same time, so every request here comes from its own uniqueClientIp().
describe('Rate limits (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const emails: string[] = [];
  let first: SignedInUser;
  let second: SignedInUser;

  const request = (
    method: 'GET' | 'PATCH' | 'PUT' | 'POST',
    path: string,
    ip: string,
    user?: SignedInUser,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        'x-forwarded-for': ip,
        ...(user ? { cookie: user.cookie } : {}),
        ...headers,
      },
      payload,
    });

  const signUp = (name: string) => {
    const email = `e2e-ratelimit-${name}-${stamp}@cipherion.test`;
    emails.push(email);
    return signUpVerified(app, `E2E ${name}`, email);
  };

  beforeAll(async () => {
    Object.assign(RATE_LIMITS, RATE_LIMIT_DEFAULTS);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    first = await signUp('first');
    second = await signUp('second');
  });

  afterAll(async () => {
    setLiftWindow(null);
    delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
    await redis.del(LIFT_KEY);
    for (const email of emails) {
      await deleteTestUser(email);
    }
    await app.close();
  });

  it('allows 60 writes a minute per user, then answers 429 with Retry-After', async () => {
    const ip = uniqueClientIp();
    const write = () =>
      request('PATCH', '/dashboard/settings', ip, first, {
        securityAlerts: true,
      });
    for (let i = 0; i < 60; i++) {
      const response = await write();
      expect(response.statusCode, response.body).toBe(200);
    }
    const refused = await write();
    expect(refused.statusCode, refused.body).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.json()).toEqual({
      statusCode: 429,
      message: 'Too many requests. Please wait a moment and try again.',
    });

    // Reads aren't limited per user, and another user has their own count.
    expect(
      (await request('GET', '/dashboard/settings', ip, first)).statusCode,
    ).toBe(200);
    const other = await request('PATCH', '/dashboard/settings', ip, second, {
      securityAlerts: true,
    });
    expect(other.statusCode, other.body).toBe(200);
  });

  it('allows 600 requests a minute per IP, then answers 429; other IPs get through', async () => {
    const ip = uniqueClientIp();
    // Unauthenticated: the limit runs before the session lookup.
    for (let i = 0; i < 600; i++) {
      const response = await request('GET', '/cipseq/projects', ip);
      expect(response.statusCode).toBe(401);
    }
    const refused = await request('GET', '/cipseq/projects', ip);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');

    expect(
      (await request('GET', '/cipseq/projects', uniqueClientIp())).statusCode,
    ).toBe(401);
    // Probes are never limited.
    expect((await request('GET', '/health', ip)).statusCode).toBe(200);
  });

  describe('lifted for flood testing (staging only)', () => {
    const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
    let keyId: string;
    const admin = (method: 'GET' | 'PUT', payload?: object) =>
      request(
        method,
        '/admin/rate-limits',
        uniqueClientIp(),
        undefined,
        payload,
        {
          authorization: `Bearer ${key}`,
        },
      );

    beforeAll(async () => {
      ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
        data: {
          name: `e2e rate limits ${stamp}`,
          keyHash: hashAdminKey(key),
          keyPrefix: key.slice(0, 16),
          createdByUserId: first.id,
        },
        select: { id: true },
      }));
    });

    afterAll(async () => {
      await cipseqPrisma.auditEvent.deleteMany({
        where: { userId: first.id, action: { startsWith: 'rate_limits.' } },
      });
      await cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } });
    });

    it('is refused where the environment does not allow it, as in production', async () => {
      delete process.env.RATE_LIMIT_BYPASS_ALLOWED;
      const refused = await admin('PUT', { lifted: true, minutes: 1 });
      expect(refused.statusCode, refused.body).toBe(403);
      expect((await admin('GET')).json()).toMatchObject({
        allowed: false,
        lifted: false,
      });
      // A window from a shared Redis lifts nothing here either.
      setLiftWindow({
        until: Date.now() + 60_000,
        liftedByUserId: first.id,
        keyId,
      });
      const ip = uniqueClientIp();
      for (let i = 0; i < 600; i++) {
        await request('GET', '/cipseq/projects', ip);
      }
      expect((await request('GET', '/cipseq/projects', ip)).statusCode).toBe(
        429,
      );
      setLiftWindow(null);
    });

    it('lifts every limit until restored, audited, then the limits apply again', async () => {
      process.env.RATE_LIMIT_BYPASS_ALLOWED = 'true';
      const lifted = await admin('PUT', { lifted: true, minutes: 1 });
      expect(lifted.statusCode, lifted.body).toBe(200);
      expect(lifted.json()).toMatchObject({
        allowed: true,
        lifted: true,
        liftedByUserId: first.id,
        liftedWithKeyId: keyId,
      });
      expect(await redis.get(LIFT_KEY)).not.toBeNull();

      // Per-user writes and per-IP requests past their limits.
      const ip = uniqueClientIp();
      for (let i = 0; i < 70; i++) {
        const write = await request(
          'PATCH',
          '/dashboard/settings',
          ip,
          second,
          {
            securityAlerts: true,
          },
        );
        expect(write.statusCode, write.body).toBe(200);
      }
      for (let i = 0; i < 620; i++) {
        expect((await request('GET', '/cipseq/projects', ip)).statusCode).toBe(
          401,
        );
      }
      // Better Auth's own limit on sign-ins (3 every 10 seconds per IP).
      const signIn = () =>
        request('POST', '/auth/sign-in/email', ip, undefined, {
          email: second.email,
          password: 'not the password',
        });
      for (let i = 0; i < 8; i++) {
        expect((await signIn()).statusCode).toBe(401);
      }

      const restored = await admin('PUT', { lifted: false });
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.json()).toMatchObject({ lifted: false, until: null });
      expect(await redis.get(LIFT_KEY)).toBeNull();
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await signIn()).statusCode);
      }
      expect(statuses).toContain(429);

      const actions = await cipseqPrisma.auditEvent.findMany({
        where: { userId: first.id, action: { startsWith: 'rate_limits.' } },
        orderBy: { createdAt: 'asc' },
        select: { action: true, metadata: true },
      });
      expect(actions).toMatchObject([
        { action: 'rate_limits.lifted', metadata: { keyId } },
        { action: 'rate_limits.restored', metadata: { keyId } },
      ]);
    });
  });
});
