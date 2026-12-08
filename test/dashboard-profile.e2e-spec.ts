import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { signUpVerified } from './helpers/users.js';

// Runs against the .env.dev database; the test user is removed afterwards.
describe('Dashboard profile (e2e)', () => {
  let app: NestFastifyApplication;
  let cookie: string;
  const email = `e2e-profile-${Date.now()}@cipherion.test`;
  const url = '/api/v1/dashboard/profile';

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

    ({ cookie } = await signUpVerified(app, 'E2E Profile User', email));
  });

  afterAll(async () => {
    await deleteTestUser(email);
    await app.close();
  });

  it('requires a session', async () => {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(401);
  });

  it('returns the profile of the signed-in user', async () => {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    const profile = response.json<Record<string, unknown>>();
    expect(profile).toMatchObject({
      name: 'E2E Profile User',
      email,
      // Only verified users can sign in.
      emailVerified: true,
    });
    expect(Object.keys(profile).sort()).toEqual([
      'accountType',
      'companyName',
      'createdAt',
      'email',
      'emailVerified',
      'id',
      'image',
      'name',
      'phoneNumber',
    ]);
    // Not chosen yet.
    expect(profile).toMatchObject({
      accountType: null,
      companyName: null,
      image: null,
    });
  });

  it('sets and removes the profile image link, and the session sees it', async () => {
    const image = 'https://cdn.example.com/avatars/e2e.png';
    const patch = (payload: object) =>
      app.inject({ method: 'PATCH', url, headers: { cookie }, payload });
    const get = async () =>
      (await app.inject({ method: 'GET', url, headers: { cookie } })).json<{
        image: string | null;
        name: string;
      }>();

    const set = await patch({ image });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ image });
    expect((await get()).image).toBe(image);

    expect(
      (await patch({ image: 'http://cdn.example.com/a.png' })).statusCode,
    ).toBe(400);
    expect((await get()).image).toBe(image);

    const removed = await patch({ image: null });
    expect(removed.statusCode).toBe(200);
    expect((await get()).image).toBeNull();
  });

  it('renames the user, and the session sees the new name', async () => {
    const patch = await app.inject({
      method: 'PATCH',
      url,
      headers: { cookie },
      payload: { name: 'Renamed User' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({ name: 'Renamed User', email });

    // GET reads the user cached with the session, so this checks the cache.
    const get = await app.inject({ method: 'GET', url, headers: { cookie } });
    expect(get.json()).toMatchObject({ name: 'Renamed User' });
  });

  it('rejects an empty name and fields other than name', async () => {
    for (const payload of [{ name: '' }, { email: 'other@cipherion.test' }]) {
      const response = await app.inject({
        method: 'PATCH',
        url,
        headers: { cookie },
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
  });
});
