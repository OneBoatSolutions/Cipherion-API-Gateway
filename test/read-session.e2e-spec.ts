import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { auth } from './../src/auth.js';
import { readSession } from './../src/auth/read-session.js';
import { prisma } from './../src/lib/prisma.js';
import { redis } from './../src/lib/redis.js';
import { uniqueClientIp } from './helpers/client-ip.js';
import { trustedOrigins } from './../src/config/env.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import {
  cookieOf,
  signUpVerified,
  TEST_PASSWORD,
  type SignedInUser,
} from './helpers/users.js';

type Headers = Record<string, string>;

// readSession() replaces Better Auth's getSession() for every signed-in request,
// so both must give the same answer. A Better Auth upgrade that changes how a
// session is signed, stored or refused fails here.
describe('readSession (e2e)', () => {
  let app: NestFastifyApplication;
  let user: SignedInUser;
  let other: SignedInUser;
  const stamp = Date.now();
  const emails = [
    `e2e-read-session-${stamp}@cipherion.test`,
    `e2e-read-session-other-${stamp}@cipherion.test`,
  ];

  const tokenOf = (signed: string) =>
    decodeURIComponent(signed).split('.')[0] as string;
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const changed = (value: string) =>
    value.replace(/\.(.)/, (_all, first: string) =>
      first === 'A' ? '.B' : '.A',
    );

  const signIn = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in/email',
      headers: {
        origin: trustedOrigins[0],
        'x-forwarded-for': uniqueClientIp(),
      },
      payload: { email: user.email, password: TEST_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    return {
      token: response.headers['set-auth-token'] as string,
      cookie: cookieOf(response),
    };
  };

  const both = async (headers: Headers) => ({
    theirs: await auth.api.getSession({ headers: fromNodeHeaders(headers) }),
    ours: await readSession(headers),
  });

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    user = await signUpVerified(app, 'Reader', emails[0] as string);
    other = await signUpVerified(app, 'Other', emails[1] as string);
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    for (const email of emails) {
      await deleteTestUser(email);
    }
    await app.close();
  });

  it('accepts what getSession accepts, with the same answer', async () => {
    const cases: [string, Headers, string][] = [
      ['bearer', bearer(user.token), user.id],
      ['decoded bearer', bearer(decodeURIComponent(user.token)), user.id],
      ['lower-case scheme', { authorization: `bearer ${user.token}` }, user.id],
      ['cookie', { cookie: user.cookie }, user.id],
      ['among cookies', { cookie: `a=1; ${user.cookie}; b=2` }, user.id],
      ['cookie twice', { cookie: `${user.cookie}; ${other.cookie}` }, user.id],
      [
        'bearer over cookie',
        { ...bearer(other.token), cookie: user.cookie },
        other.id,
      ],
      [
        'bad bearer, good cookie',
        { ...bearer(changed(user.token)), cookie: user.cookie },
        user.id,
      ],
      [
        'other scheme, good cookie',
        { authorization: 'Basic abc', cookie: user.cookie },
        user.id,
      ],
    ];
    for (const [name, headers, id] of cases) {
      const { theirs, ours } = await both(headers);
      expect(ours, name).toEqual(theirs);
      expect(ours?.user.id, name).toBe(id);
    }
  });

  it('refuses what getSession refuses', async () => {
    const cases: [string, Headers][] = [
      ['nothing', {}],
      ['changed bearer', bearer(changed(user.token))],
      [
        'changed cookie',
        {
          cookie: user.cookie.replace(
            tokenOf(user.token),
            tokenOf(other.token),
          ),
        },
      ],
      ['unsigned', bearer(tokenOf(user.token))],
      ['no padding', bearer(decodeURIComponent(user.token).replace(/=$/, ''))],
      [
        "another session's signature",
        bearer(
          `${tokenOf(user.token)}.${decodeURIComponent(other.token).split('.')[1]}`,
        ),
      ],
    ];
    for (const [name, headers] of cases) {
      expect(await both(headers), name).toEqual({ theirs: null, ours: null });
    }
  });

  it('refuses a signed-out session at once', async () => {
    const { token } = await signIn();
    await expect(readSession(bearer(token))).resolves.not.toBeNull();

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-out',
      headers: { origin: trustedOrigins[0], ...bearer(token) },
    });
    expect(response.statusCode).toBe(200);
    expect(await both(bearer(token))).toEqual({ theirs: null, ours: null });
  });

  it('falls back to the database when Redis lost the session', async () => {
    const { token } = await signIn();
    await redis.del(tokenOf(token));

    const { theirs, ours } = await both(bearer(token));
    expect(ours?.user.id).toBe(user.id);
    expect(ours).toEqual(theirs);
  });

  it('refuses and deletes an expired session', async () => {
    for (const read of [
      (headers: Headers) =>
        auth.api.getSession({ headers: fromNodeHeaders(headers) }),
      readSession,
    ]) {
      const { token } = await signIn();
      const where = { token: tokenOf(token) };
      await redis.del(where.token);
      await prisma.session.update({
        where,
        data: { expiresAt: new Date(Date.now() - 1000) },
      });

      expect(await read(bearer(token))).toBeNull();
      expect(await prisma.session.findUnique({ where })).toBeNull();
    }
  });

  it('answers 503 while Redis is down', async () => {
    vi.spyOn(redis, 'get').mockRejectedValue(new Error('down'));

    await expect(readSession(bearer(user.token))).rejects.toMatchObject({
      statusCode: 503,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboard/profile',
      headers: bearer(user.token),
    });
    expect(response.statusCode).toBe(503);
  });
});
