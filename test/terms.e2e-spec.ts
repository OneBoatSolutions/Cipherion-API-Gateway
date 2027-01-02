import { createHash, randomBytes } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { prisma } from './../src/lib/prisma.js';
import { hashAdminKey } from './../src/master/admin-keys.js';
import {
  clearTermsCache,
  TERMS_ACCEPTANCE_DAYS,
  TERMS_CHECKS,
} from './../src/terms/terms.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

interface Notification {
  type: string;
  id: string;
  termsVersion?: string;
  acceptBy?: string;
  createdAt: string;
}

// Publishing and accepting the Terms and Conditions, against the .env.dev
// databases. The checks are on only in this file's process (setup-e2e.ts turns
// them off for the others), and every version published here is removed after.
describe('Terms and Conditions (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const emails: string[] = [];
  const versionIds: string[] = [];
  const key = `cip_admin_${randomBytes(32).toString('base64url')}`;
  let keyId: string;
  let existing: SignedInUser;

  const signUp = async (name: string) => {
    const email = `e2e-terms-${name}-${stamp}@cipherion.test`;
    emails.push(email);
    return signUpVerified(app, `E2E ${name}`, email);
  };

  const asUser = (
    user: SignedInUser,
    method: 'GET' | 'POST',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: user.cookie },
      payload,
    });

  const asAdmin = (method: 'GET' | 'POST', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${key}` },
      payload,
    });

  const publish = async (version: string, content: string) => {
    const response = await asAdmin('POST', '/admin/terms', {
      version,
      content,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ id: string; publishedAt: string }>();
    versionIds.push(body.id);
    return body;
  };

  const termsNotices = async (user: SignedInUser) => {
    const response = await asUser(user, 'GET', '/workspace');
    expect(response.statusCode).toBe(200);
    return response
      .json<{ notifications: Notification[] }>()
      .notifications.filter(({ type }) => type === 'TERMS_ACCEPTANCE_REQUIRED');
  };

  beforeAll(async () => {
    TERMS_CHECKS.enabled = true;
    TERMS_CHECKS.acceptanceDays = TERMS_ACCEPTANCE_DAYS;
    clearTermsCache();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    // Signed up before any version below is published.
    existing = await signUp('existing');
    ({ id: keyId } = await cipseqPrisma.adminApiKey.create({
      data: {
        name: `e2e terms ${stamp}`,
        keyHash: hashAdminKey(key),
        keyPrefix: key.slice(0, 16),
        createdByUserId: existing.id,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    // Deleting the users removes their acceptances, so the versions can go.
    for (const email of emails) {
      await deleteTestUser(email);
    }
    await prisma.termsAcceptance.deleteMany({
      where: { termsVersionId: { in: versionIds } },
    });
    await prisma.termsVersion.deleteMany({ where: { id: { in: versionIds } } });
    // The key's creator is the user its audit rows are written under.
    await cipseqPrisma.auditEvent.deleteMany({
      where: { userId: existing.id, action: 'terms.published' },
    });
    await cipseqPrisma.adminApiKey.deleteMany({ where: { id: keyId } });
    TERMS_CHECKS.enabled = false;
    TERMS_CHECKS.acceptanceDays = TERMS_ACCEPTANCE_DAYS;
    clearTermsCache();
    await app.close();
  });

  it('publishes, lists and reads versions with an admin API key only', async () => {
    const noKey = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/terms',
      payload: { version: `e2e-${stamp}-x`, content: 'x' },
    });
    expect(noKey.statusCode).toBe(404);
    const asSession = await asUser(existing, 'GET', '/admin/terms');
    expect(asSession.statusCode).toBe(404);

    const bad = await asAdmin('POST', '/admin/terms', {
      version: ' spaces ',
      content: '',
    });
    expect(bad.statusCode).toBe(400);

    const content = `# Terms ${stamp}\n\nBe kind. ✓`;
    const published = await publish(`e2e-${stamp}-1`, content);
    expect(published).toMatchObject({
      version: `e2e-${stamp}-1`,
      content,
      contentSha256: createHash('sha256').update(content).digest('hex'),
      publishedByKeyId: keyId,
      acceptedCount: 0,
    });
    const audited = await cipseqPrisma.auditEvent.findMany({
      where: { userId: existing.id, action: 'terms.published' },
      select: { metadata: true },
    });
    expect(audited).toEqual([
      {
        metadata: {
          termsVersionId: published.id,
          version: `e2e-${stamp}-1`,
          contentSha256: createHash('sha256').update(content).digest('hex'),
          keyId,
          keyName: `e2e terms ${stamp}`,
        },
      },
    ]);

    const again = await asAdmin('POST', '/admin/terms', {
      version: `e2e-${stamp}-1`,
      content: 'other',
    });
    expect(again.statusCode).toBe(409);

    const list = await asAdmin('GET', '/admin/terms');
    expect(list.statusCode).toBe(200);
    const [newest] = list.json<Record<string, unknown>[]>();
    expect(newest).toMatchObject({ id: published.id, acceptedCount: 0 });
    expect(newest).not.toHaveProperty('content');

    const one = await asAdmin('GET', `/admin/terms/${published.id}`);
    expect(one.json()).toMatchObject({ id: published.id, content });

    const current = await app.inject({
      method: 'GET',
      url: '/api/v1/terms/current',
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      id: published.id,
      version: `e2e-${stamp}-1`,
      content,
    });
  });

  it('gives an existing user 30 days, with a workspace notice', async () => {
    const [current] = versionIds.slice(-1);
    const profile = await asUser(existing, 'GET', '/dashboard/profile');
    expect(profile.statusCode).toBe(200);

    const notices = await termsNotices(existing);
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(notice.id).toBe(current);
    expect(
      new Date(notice.acceptBy!).getTime() -
        new Date(notice.createdAt).getTime(),
    ).toBe(TERMS_ACCEPTANCE_DAYS * 86_400_000);
  });

  it('makes a new user accept first, then lets them in', async () => {
    const [current] = versionIds.slice(-1);
    const user = await signUp('new');

    const refused = await asUser(user, 'GET', '/dashboard/profile');
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      code: 'TERMS_NOT_ACCEPTED',
      termsVersionId: current,
      version: `e2e-${stamp}-1`,
    });
    expect(await termsNotices(user)).toHaveLength(1);

    const accepted = await asUser(user, 'POST', '/terms/accept', {
      termsVersionId: current,
    });
    expect(accepted.statusCode).toBe(200);
    const { acceptedAt } = accepted.json<{ acceptedAt: string }>();
    expect(
      await prisma.termsAcceptance.findUnique({
        where: {
          userId_termsVersionId: { userId: user.id, termsVersionId: current },
        },
        select: { ipAddress: true },
      }),
    ).toEqual({ ipAddress: expect.any(String) });

    const repeated = await asUser(user, 'POST', '/terms/accept', {
      termsVersionId: current,
    });
    expect(repeated.json()).toMatchObject({ acceptedAt });

    expect((await asUser(user, 'GET', '/dashboard/profile')).statusCode).toBe(
      200,
    );
    expect(await termsNotices(user)).toHaveLength(0);

    const list = await asAdmin('GET', '/admin/terms');
    expect(list.json<{ acceptedCount: number }[]>()[0].acceptedCount).toBe(1);
  });

  it('blocks an existing user after the deadline, until they accept the newest', async () => {
    const [older] = versionIds.slice(-1);
    const newer = await publish(`e2e-${stamp}-2`, 'Version two');
    // The 30 days, as if they had passed.
    TERMS_CHECKS.acceptanceDays = 0;

    try {
      const refused = await asUser(existing, 'GET', '/dashboard/profile');
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({
        code: 'TERMS_NOT_ACCEPTED',
        termsVersionId: newer.id,
      });

      const stale = await asUser(existing, 'POST', '/terms/accept', {
        termsVersionId: older,
      });
      expect(stale.statusCode).toBe(409);

      const accepted = await asUser(existing, 'POST', '/terms/accept', {
        termsVersionId: newer.id,
      });
      expect(accepted.statusCode).toBe(200);
      expect(
        (await asUser(existing, 'GET', '/dashboard/profile')).statusCode,
      ).toBe(200);
    } finally {
      TERMS_CHECKS.acceptanceDays = TERMS_ACCEPTANCE_DAYS;
    }
  });
});
