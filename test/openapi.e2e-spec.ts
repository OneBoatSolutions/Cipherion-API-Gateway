import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import type { OpenAPIObject } from '@nestjs/swagger';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { setupOpenApi } from './../src/openapi.js';

describe('OpenAPI docs (e2e)', () => {
  let app: NestFastifyApplication;
  let document: OpenAPIObject;

  // One app per file: closing it also closes the shared Prisma and Redis clients.
  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await setupOpenApi(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/docs-json',
    });
    expect(response.statusCode).toBe(200);
    document = response.json();
  });

  it('serves Swagger UI without a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/docs' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });

  it('documents the gateway routes under /api/v1', () => {
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(['/api/v1', '/api/v1/health', '/api/v1/ready']),
    );
    expect(document.paths['/api/v1/ready'].get?.responses).toHaveProperty(
      '503',
    );
  });

  it('documents the dashboard routes behind the session cookie', () => {
    for (const path of ['profile', 'settings']) {
      const route = document.paths[`/api/v1/dashboard/${path}`];

      expect(route.get?.tags).toEqual(['dashboard']);
      expect(route.patch?.security).toEqual([{ cookie: [] }]);
    }
    expect(document.components?.schemas).toHaveProperty('UpdateProfileDto');
    expect(document.components?.schemas).toHaveProperty('UpdateSettingsDto');
  });

  it('documents the account type, set once with a 409', () => {
    const route = document.paths['/api/v1/dashboard/account-type'];

    expect(route.get?.tags).toEqual(['dashboard']);
    expect(Object.keys(route.put?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '409',
    ]);
    const schemas = document.components?.schemas ?? {};
    expect(schemas).toHaveProperty('SetAccountTypeDto');
    for (const name of [
      'AccountTypeResponse',
      'ProfileWithAccountResponse',
      'SettingsWithAccountResponse',
    ]) {
      expect(JSON.stringify(schemas[name])).toContain('accountType');
    }
    expect(JSON.stringify(schemas.WorkspaceResponse)).toContain('"account"');
  });

  it('documents the metrics endpoints fully for the frontend', () => {
    const parameters = (path: string) =>
      Object.fromEntries(
        (document.paths[path].get?.parameters ?? []).map((parameter) => {
          const { name, required, schema } = parameter as {
            name: string;
            required?: boolean;
            schema?: { enum?: string[] };
          };
          return [name, { required: Boolean(required), enum: schema?.enum }];
        }),
      );

    const leaderboard =
      document.paths['/api/v1/cipseq/metrics/leaderboard'].get;
    expect(leaderboard?.tags).toEqual(['cipseq']);
    expect(leaderboard?.description).toContain('| `today` |');
    expect(parameters('/api/v1/cipseq/metrics/leaderboard')).toEqual({
      period: {
        required: false,
        enum: ['today', 'week', 'month', 'year', 'all'],
      },
    });
    expect(Object.keys(leaderboard?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
    ]);

    const usage = document.paths['/api/v1/cipseq/metrics/usage'].get;
    expect(parameters('/api/v1/cipseq/metrics/usage')).toEqual({
      scope: {
        required: true,
        enum: ['project', 'group', 'user', 'device'],
      },
      id: { required: true, enum: undefined },
      period: { required: true, enum: ['today', 'week', 'month', 'year'] },
    });
    expect(Object.keys(usage?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '404',
    ]);
    const examples = (
      (usage?.responses ?? {})['200'] as unknown as {
        content: { 'application/json': { examples: Record<string, unknown> } };
      }
    ).content['application/json'].examples;
    expect(Object.keys(examples)).toEqual(['today', 'week', 'year']);

    const schemas = document.components?.schemas ?? {};
    for (const name of [
      'MetricsTotals',
      'MetricsBucket',
      'LeaderboardProject',
      'LeaderboardUser',
      'LeaderboardDevice',
      'LeaderboardResponse',
      'UsageResponse',
    ]) {
      expect(schemas, name).toHaveProperty(name);
    }
    expect(schemas.MetricsBucket).toMatchObject({
      properties: {
        start: { type: 'string', format: 'date-time' },
        encryptions: { type: 'integer' },
      },
    });
  });

  it('lists the Better Auth endpoints instead of the wildcard route', () => {
    const signIn = document.paths['/api/v1/auth/sign-in/email'].post;

    expect(signIn?.tags).toEqual(['auth']);
    expect(signIn?.security).toBeUndefined();
    expect(document.paths).toHaveProperty('/api/v1/auth/get-session');
    expect(Object.keys(document.paths).some((p) => p.includes('*'))).toBe(
      false,
    );
    expect(document.components?.schemas).toHaveProperty('User');
  });

  it('documents the engine listener routes, pointed at the engine port', () => {
    const engineRoutes = [
      '/api/v1/cipseq/devices/{deviceId}/certificate',
      '/api/v1/cipseq/devices/{deviceId}/certificate/renew',
      '/api/v1/cipseq/crypto/encrypt',
      '/api/v1/cipseq/crypto/decrypt',
      '/api/v1/cipseq/crypto/operations/{requestId}/result',
    ];
    for (const path of engineRoutes) {
      const route = document.paths[path]?.post;
      expect(route?.tags, path).toEqual(['engine']);
      expect(route?.servers?.[0].url).toBe('https://{host}:{port}');
      expect(route?.responses).toHaveProperty('429');
    }
    const encrypt = document.paths['/api/v1/cipseq/crypto/encrypt'].post;
    expect(encrypt?.security).toEqual([{ session: [], deviceCertificate: [] }]);
    expect(encrypt?.responses).toHaveProperty('495');
    expect(
      document.paths['/api/v1/cipseq/devices/{deviceId}/certificate/renew'].post
        ?.security,
    ).toEqual([{ deviceCertificate: [] }]);

    // Registration is on both ports: one entry, both servers.
    const register = document.paths['/api/v1/cipseq/devices'].post;
    expect(register?.tags).toEqual(['cipseq']);
    expect(register?.servers?.map(({ description }) => description)).toEqual([
      'Console port',
      'Engine listener',
    ]);

    const schemas = document.components?.schemas ?? {};
    const optional = (name: string) =>
      Object.keys(
        (schemas[name] as { properties: Record<string, unknown> }).properties,
      );
    expect(optional('DecryptEnvelopeDto')).toEqual(
      expect.arrayContaining([
        'groupId',
        'gdekVersion',
        'requestId',
        'dataKind',
        'mimeType',
        'sizeBytes',
        'requestedAt',
        'itemHash',
      ]),
    );
    expect(optional('OperationResultDto')).toEqual(
      expect.arrayContaining(['status', 'errorCode', 'itemHash', 'durationMs']),
    );
    expect(document.components?.securitySchemes).toMatchObject({
      session: { type: 'http', scheme: 'bearer' },
      deviceCertificate: { type: 'mutualTLS' },
    });
  });

  it('documents the desktop sign-in routes', () => {
    const start = document.paths['/api/v1/auth/desktop/start'].get;
    expect(start?.tags).toEqual(['auth']);
    expect(
      (start?.parameters ?? []).map(
        (parameter) => (parameter as { name: string }).name,
      ),
    ).toEqual(
      expect.arrayContaining([
        'provider',
        'port',
        'state',
        'challenge',
        'challenge_method',
      ]),
    );
    expect(document.paths).toHaveProperty('/api/v1/auth/desktop/begin');
    expect(document.paths).toHaveProperty('/api/v1/auth/desktop/finish');
  });

  it("leaves out auth routes that can't work here, and asks for the PKCE verifier", () => {
    for (const path of [
      'change-email',
      'delete-user',
      'delete-user/callback',
      'reset-password/{token}',
      'one-time-token/generate',
      'verify-email',
    ]) {
      expect(document.paths, path).not.toHaveProperty(`/api/v1/auth/${path}`);
    }
    const verify = document.paths['/api/v1/auth/one-time-token/verify'].post;
    expect(JSON.stringify(verify?.requestBody)).toContain('"verifier"');
  });

  it('documents the admin routes behind the admin API key, as a bearer token', () => {
    expect(document.components?.securitySchemes?.adminKey).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    const publish = document.paths['/api/v1/admin/terms'].post;
    const operations = [
      publish,
      document.paths['/api/v1/admin/terms'].get,
      document.paths['/api/v1/admin/terms/{termsVersionId}'].get,
      document.paths['/api/v1/admin/metrics'].get,
    ];
    for (const operation of operations) {
      expect(operation?.security).toEqual([{ adminKey: [] }]);
    }
    expect(publish?.description).toContain(
      '`Authorization: Bearer cip_admin_<43 characters>`',
    );
    expect(Object.keys(publish?.responses ?? {})).toEqual(
      expect.arrayContaining(['201', '400', '404', '409', '429']),
    );
  });

  afterAll(async () => {
    await app.close();
  });
});
