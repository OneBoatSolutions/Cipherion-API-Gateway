import { randomBytes, randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './../src/app.module.js';
import { runAdminKeys } from './../src/cli/admin-keys.js';
import { configureApp } from './../src/app.setup.js';
import { useMasterEmailsForTests } from './../src/master/master-accounts.js';
import { cipseqPrisma } from './../src/lib/cipseq-prisma.js';
import { mailer } from './../src/lib/mailer.js';
import { prisma } from './../src/lib/prisma.js';
import { flushRequestStats } from './../src/lib/request-stats.js';
import { refreshMasterMetrics } from './../src/master/master-metrics-snapshot.js';
import { deleteTestUser } from './helpers/delete-test-user.js';
import { type SignedInUser, signUpVerified } from './helpers/users.js';
import { testStamp } from './helpers/stamp.js';

interface Stats {
  apiCalls: { total: number; byArea: Record<string, number> };
  engineCalls: { total: number };
  successRate: {
    encrypt: { succeeded: number; rate: number | null };
    decrypt: { failed: number };
  };
  errors: {
    engine: { items: { operation: string; code: string; count: number }[] };
    gateway: { items: { status: number }[] };
  };
  latencyByOs: { os: string; operation: string; avgMs: number | null }[];
  bytesByOs: { os: string; operation: string; bytes: number }[];
  leaderboard: {
    userId: string;
    plan: string;
    operations: number;
    bytesEncrypted: number;
    projects: number;
  }[];
  topEndpoints: { route: string; count: number; avgMs: number }[];
  users: { active: number; inactive: number; never: number };
  projects: { active: number; inactive: number; never: number };
  totals: Record<string, number>;
  series: unknown[];
}

// Admin API keys (managed only with `npm run admin-keys`, src/cli/admin-keys.ts)
// and the platform statistics, against the .env.dev databases.
// Engine operations are written directly as delivery rows, so the statistics
// have something to show without a device. Test rows are removed afterwards.
describe('Admin API keys and platform statistics (e2e)', () => {
  let app: NestFastifyApplication;
  const stamp = testStamp();
  const emails: string[] = [];
  const keyIds: string[] = [];
  let master: SignedInUser;
  let other: SignedInUser;
  let key: string;
  const projectId = randomUUID();
  const groupId = randomUUID();
  const deviceId = `dvc_${randomBytes(32).toString('base64url')}`;
  const auditIds: string[] = [];
  const logged: string[] = [];

  const signUp = async (name: string) => {
    const email = `e2e-admin-${name}-${stamp}@cipherion.test`;
    emails.push(email);
    return signUpVerified(app, `E2E ${name}`, email);
  };

  const asUser = (
    user: SignedInUser,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: user.cookie },
      payload,
    });

  // The command, without a process: what it prints, and its exit code.
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAdminKeys(argv, {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  };

  const withKey = (path: string, value = key) =>
    app.inject({
      method: 'GET',
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${value}` },
    });

  beforeAll(async () => {
    const write = (chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(write);
    vi.spyOn(process.stderr, 'write').mockImplementation(write);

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
    other = await signUp('other');
    // The command reads the master list from the table, so this master is a
    // real row, removed afterwards.
    await prisma.masterAccount.create({
      data: { email: master.email.toLowerCase() },
    });
    useMasterEmailsForTests([master.email]);

    // One project with one group and a Windows device, and two operations by
    // the master: an encrypt that succeeded and a decrypt that failed.
    await cipseqPrisma.project.create({
      data: {
        id: projectId,
        name: 'E2E stats',
        description: 'e2e',
        adminUserId: master.id,
      },
    });
    await cipseqPrisma.group.create({
      data: { id: groupId, projectId, name: 'E2E', description: 'e2e' },
    });
    await cipseqPrisma.device.create({
      data: {
        id: deviceId,
        userId: master.id,
        publicKey: 'e2e',
        os: 'WINDOWS',
      },
    });
    for (const [operation, outcome] of [
      ['ENCRYPT', 'SUCCEEDED'],
      ['DECRYPT', 'FAILED'],
    ] as const) {
      const audit = await cipseqPrisma.auditEvent.create({
        data: {
          userId: master.id,
          action: 'device.envelope_delivered',
          projectId,
        },
      });
      auditIds.push(audit.id);
      await cipseqPrisma.envelopeDelivery.create({
        data: {
          requestId: randomUUID(),
          auditEventId: audit.id,
          operation,
          status: 'APPROVED',
          userId: master.id,
          deviceId,
          groupId,
          projectId,
          gdekVersion: 1,
          certificateSerial: 'e2e',
          dataKind: 'TEXT',
          sizeBytes: 1000,
          requestedAt: new Date(),
          outcome,
          errorCode: outcome === 'FAILED' ? 'E2E_FAILURE' : null,
          durationMs: 40,
          completedAt: new Date(),
          reportedAt: new Date(),
        },
      });
    }
  });

  afterAll(async () => {
    useMasterEmailsForTests([]);
    await prisma.masterAccount.deleteMany({
      where: { email: master.email.toLowerCase() },
    });
    await cipseqPrisma.envelopeDelivery.deleteMany({ where: { projectId } });
    await cipseqPrisma.auditEvent.deleteMany({
      where: {
        OR: [
          { id: { in: auditIds } },
          { userId: { in: [master.id, other.id] } },
        ],
      },
    });
    await cipseqPrisma.group.deleteMany({ where: { id: groupId } });
    await cipseqPrisma.project.deleteMany({ where: { id: projectId } });
    await cipseqPrisma.device.deleteMany({ where: { id: deviceId } });
    await cipseqPrisma.adminApiKey.deleteMany({
      where: { id: { in: keyIds } },
    });
    for (const email of emails) {
      await deleteTestUser(email);
    }
    await app.close();
    vi.restoreAllMocks();
  });

  describe('managing keys with the command', () => {
    it('has no web routes left, even for a master', async () => {
      for (const [method, path] of [
        ['POST', '/master/admin-keys'],
        ['POST', '/master/admin-keys/list'],
        ['DELETE', `/master/admin-keys/${randomUUID()}`],
        ['GET', `/master/users/${other.id}`],
        ['GET', '/master/debug'],
      ] as const) {
        expect((await asUser(master, method, path, {})).statusCode).toBe(404);
      }
    });

    it('acts only for a master account, and explains its usage', async () => {
      const refused = await cli(
        'create',
        '--name',
        'Nope',
        '--as',
        other.email,
      );
      expect(refused.code).toBe(2);
      expect(
        await cipseqPrisma.adminApiKey.count({
          where: { createdByUserId: other.id },
        }),
      ).toBe(0);
      expect((await cli('create', '--name', 'No master')).code).toBe(1);
      expect((await cli('delete', 'x')).err.join('\n')).toContain('Usage:');
    });

    it('creates a key, printed once, audited and emailed to the master accounts', async () => {
      vi.mocked(mailer.send).mockClear();
      const created = await cli(
        'create',
        '--name',
        'Management dashboard',
        '--as',
        master.email.toUpperCase(),
      );
      expect(created.code, created.err.join('\n')).toBe(0);
      key = created.out.find((line) => line.startsWith('cip_admin_'))!;
      expect(key).toMatch(/^cip_admin_[A-Za-z0-9_-]{43}$/);
      const id = /admin API key (\S+)/.exec(created.out[0])![1];
      keyIds.push(id);

      const stored = await cipseqPrisma.adminApiKey.findUniqueOrThrow({
        where: { id },
      });
      expect(stored.createdByUserId).toBe(master.id);
      expect(JSON.stringify(stored)).not.toContain(key);
      expect(vi.mocked(mailer.send)).toHaveBeenCalledWith(
        expect.objectContaining({
          to: master.email,
          subject: 'A Cipherion admin API key was created',
        }),
        master.id,
      );
      const audit = await cipseqPrisma.auditEvent.findFirst({
        where: { userId: master.id, action: 'admin_key.created' },
      });
      expect(audit?.metadata).toEqual({
        keyId: id,
        name: 'Management dashboard',
      });
    });

    it('lists keys without the key itself', async () => {
      const listed = await cli('list');
      expect(listed.code).toBe(0);
      const line = listed.out.find((row) => row.startsWith(keyIds[0]));
      expect(line).toContain('active');
      expect(line).toContain('"Management dashboard"');
      expect(line).toContain(`${key.slice(0, 16)}…`);
      expect(listed.out.join('\n')).not.toContain(key);
    });
  });

  describe('GET /admin/metrics', () => {
    it.each([
      ['no key', undefined],
      ['a wrong key', `cip_admin_${'x'.repeat(43)}`],
      ['a session cookie instead', 'cookie'],
    ])('answers 404 with %s', async (_label, value) => {
      const response =
        value === undefined
          ? await app.inject({ method: 'GET', url: '/api/v1/admin/metrics' })
          : value === 'cookie'
            ? await asUser(master, 'GET', '/admin/metrics')
            : await withKey('/admin/metrics', value);
      expect(response.statusCode).toBe(404);
    });

    it('serves the snapshot with the new sections', async () => {
      await refreshMasterMetrics();
      const response = await withKey('/admin/metrics');
      expect(response.statusCode, response.body).toBe(200);
      const { periods } = response.json<{
        periods: Record<string, Stats>;
      }>();
      expect(Object.keys(periods)).toEqual(['today', 'week', 'month', 'year']);
      expect(periods.today.successRate.encrypt.succeeded).toBeGreaterThan(0);
      expect(periods.today.leaderboard.map(({ userId }) => userId)).toContain(
        master.id,
      );
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('computes a custom range live, with every statistic', async () => {
      // A route that doesn't read the fixture group, which has no keys.
      for (let index = 0; index < 3; index += 1) {
        const settings = await asUser(master, 'GET', '/dashboard/settings');
        expect(settings.statusCode, settings.body).toBe(200);
      }
      await flushRequestStats();

      const to = new Date();
      const from = new Date(to.getTime() - 60 * 60 * 1000);
      const response = await withKey(
        `/admin/metrics?from=${from.toISOString()}&to=${to.toISOString()}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      const { range } = response.json<{ range: Stats }>();

      expect(range.totals.encryptions).toBeGreaterThan(0);
      expect(range.series.length).toBeGreaterThan(0);
      expect(range.apiCalls.byArea.dashboard).toBeGreaterThanOrEqual(3);
      // Other tests share the database, so the route may not make the top 10:
      // the stored counter row is checked instead.
      const stored = await cipseqPrisma.apiRequestStat.findMany({
        where: {
          route: '/api/v1/dashboard/settings',
          method: 'GET',
          status: 200,
          hour: { gte: new Date(from.getTime() - 60 * 60 * 1000) },
        },
      });
      expect(
        stored.reduce((sum, row) => sum + Number(row.count), 0),
      ).toBeGreaterThanOrEqual(3);
      expect(range.topEndpoints.length).toBeGreaterThan(0);
      expect(range.successRate.encrypt.succeeded).toBeGreaterThan(0);
      expect(range.successRate.decrypt.failed).toBeGreaterThan(0);
      expect(range.errors.engine.items).toContainEqual({
        operation: 'DECRYPT',
        code: 'E2E_FAILURE',
        count: 1,
      });
      expect(
        range.latencyByOs.find(
          ({ os, operation }) => os === 'WINDOWS' && operation === 'ENCRYPT',
        )?.avgMs,
      ).not.toBeNull();
      expect(
        range.bytesByOs.find(
          ({ os, operation }) => os === 'WINDOWS' && operation === 'ENCRYPT',
        )?.bytes,
      ).toBeGreaterThanOrEqual(1000);
      expect(
        range.leaderboard.find(({ userId }) => userId === master.id),
      ).toMatchObject({
        plan: 'MASTER',
        operations: 2,
        bytesEncrypted: 1000,
        projects: 1,
      });
      expect(range.users.active).toBeGreaterThan(0);
      expect(range.projects.active).toBeGreaterThan(0);
      // The engine's error code is in the response, never in the logs.
      expect(logged.join('')).not.toContain('E2E_FAILURE');
    });

    it('refuses an invalid range', async () => {
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const response = await withKey(
        `/admin/metrics?from=2026-01-01T00:00:00Z&to=${future}`,
      );
      expect(response.statusCode).toBe(400);
      expect((await withKey('/admin/metrics?from=yesterday')).statusCode).toBe(
        400,
      );
    });

    it('gives master accounts the same custom range', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 60 * 60 * 1000);
      const response = await asUser(
        master,
        'GET',
        `/master/metrics?from=${from.toISOString()}&to=${to.toISOString()}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<{ range: Stats }>().range.leaderboard).toBeDefined();
    });
  });

  describe('revoking with the command', () => {
    it('stops the key at once, and says so again without a second audit', async () => {
      const revoke = () => cli('revoke', keyIds[0], '--as', master.email);
      const first = await revoke();
      expect(first.code).toBe(0);
      expect(first.out[0]).toContain('Revoked');
      expect((await withKey('/admin/metrics')).statusCode).toBe(404);
      const again = await revoke();
      expect(again.code).toBe(0);
      expect(again.out[0]).toContain('already revoked');
      expect(
        await cipseqPrisma.auditEvent.count({
          where: { userId: master.id, action: 'admin_key.revoked' },
        }),
      ).toBe(1);
    });

    it('refuses an unknown key id', async () => {
      const unknown = await cli('revoke', randomUUID(), '--as', master.email);
      expect(unknown.code).toBe(2);
    });
  });

  it('never logs a key', () => {
    expect(logged.join('')).not.toContain(key);
  });
});
