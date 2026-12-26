import { createHash } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import {
  acceptBy,
  acceptTerms,
  assertTermsAccepted,
  clearTermsCache,
  listTerms,
  pendingTerms,
  publishTerms,
  TERMS_NOT_ACCEPTED,
} from './terms.js';

const db = vi.hoisted(() => ({
  termsVersion: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
  },
  termsAcceptance: { findUnique: vi.fn(), upsert: vi.fn() },
}));

vi.mock('../lib/prisma.js', () => ({ prisma: db }));

const side = vi.hoisted(() => ({
  adminKeyOwner: vi.fn(),
  findMasterAccounts: vi.fn(),
  auditEvent: vi.fn(),
  send: vi.fn(),
}));
vi.mock('../master/admin-keys.js', () => ({
  adminKeyOwner: side.adminKeyOwner,
  findMasterAccounts: side.findMasterAccounts,
}));
vi.mock('../cipseq/audit.js', () => ({ auditEvent: side.auditEvent }));
vi.mock('../lib/mailer.js', () => ({ mailer: { send: side.send } }));

const DAY = 86_400_000;
const publishedAt = new Date('2026-12-01T00:00:00.000Z');
const current = { id: 'terms-2', version: '2026-12', publishedAt };
// Signed up before the version was published.
const existing = { id: 'user-1', createdAt: new Date('2026-06-01T00:00:00Z') };
const deadline = new Date(publishedAt.getTime() + 30 * DAY);

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });

describe('terms', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearTermsCache();
    db.termsVersion.findFirst.mockResolvedValue(current);
    db.termsAcceptance.findUnique.mockResolvedValue(null);
    side.adminKeyOwner.mockResolvedValue({
      name: 'Admin dashboard',
      createdByUserId: 'master-1',
    });
    side.findMasterAccounts.mockResolvedValue([]);
    side.auditEvent.mockResolvedValue({});
  });

  describe('acceptBy', () => {
    it('gives users who existed at publishing 30 days', () => {
      expect(acceptBy(current, existing.createdAt)).toEqual(deadline);
    });

    it('gives users who signed up later no grace, even from the session cache', () => {
      const signedUp = '2026-12-10T08:00:00.000Z';
      expect(acceptBy(current, signedUp)).toEqual(new Date(signedUp));
    });
  });

  describe('assertTermsAccepted', () => {
    it('allows everything while no version is published', async () => {
      db.termsVersion.findFirst.mockResolvedValue(null);

      await expect(assertTermsAccepted(existing)).resolves.toBeUndefined();
      expect(db.termsAcceptance.findUnique).not.toHaveBeenCalled();
    });

    it('reads nothing but the cached version before the deadline', async () => {
      const now = new Date(deadline.getTime() - 1);

      await assertTermsAccepted(existing, now);
      await assertTermsAccepted(existing, now);

      expect(db.termsVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(db.termsAcceptance.findUnique).not.toHaveBeenCalled();
    });

    it('refuses after the deadline until the user accepts', async () => {
      const refusal = await assertTermsAccepted(existing, deadline).catch(
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        error: 'Forbidden',
        code: TERMS_NOT_ACCEPTED,
        termsVersionId: 'terms-2',
        version: '2026-12',
        acceptBy: deadline.toISOString(),
        message: 'Accept the Terms and Conditions to continue',
      });
      expect(db.termsAcceptance.findUnique).toHaveBeenCalledWith({
        where: {
          userId_termsVersionId: {
            userId: 'user-1',
            termsVersionId: 'terms-2',
          },
        },
        select: { userId: true },
      });
    });

    it('allows a user who accepted the current version', async () => {
      db.termsAcceptance.findUnique.mockResolvedValue({ userId: 'user-1' });

      await expect(
        assertTermsAccepted(existing, deadline),
      ).resolves.toBeUndefined();
    });

    it('refuses a new user straight away', async () => {
      const newUser = { id: 'user-2', createdAt: new Date('2026-12-10') };

      await expect(
        assertTermsAccepted(newUser, new Date('2026-12-10T00:01:00Z')),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('fails closed with 503 when the database is down', async () => {
      db.termsVersion.findFirst.mockRejectedValue(new Error('down'));

      await expect(assertTermsAccepted(existing)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('passes a full pool on unchanged, so the shared filter answers 503 and logs it once', async () => {
      const full = new Error('timeout exceeded when trying to connect');
      db.termsVersion.findFirst.mockRejectedValue(full);

      await expect(assertTermsAccepted(existing)).rejects.toBe(full);
    });
  });

  describe('pendingTerms', () => {
    it('gives the version and deadline until it is accepted', async () => {
      await expect(pendingTerms(existing)).resolves.toEqual({
        terms: current,
        acceptBy: deadline,
      });

      db.termsAcceptance.findUnique.mockResolvedValue({ userId: 'user-1' });
      await expect(pendingTerms(existing)).resolves.toBeNull();
    });

    it('is null while no version is published', async () => {
      db.termsVersion.findFirst.mockResolvedValue(null);

      await expect(pendingTerms(existing)).resolves.toBeNull();
    });
  });

  describe('acceptTerms', () => {
    const evidence = { ipAddress: '203.0.113.7', userAgent: 'x'.repeat(600) };

    it('records the current version once, with the evidence', async () => {
      const acceptedAt = new Date('2026-12-02T00:00:00Z');
      db.termsAcceptance.upsert.mockResolvedValue({ acceptedAt });

      await expect(acceptTerms('user-1', 'terms-2', evidence)).resolves.toEqual(
        {
          termsVersionId: 'terms-2',
          version: '2026-12',
          acceptedAt,
        },
      );
      expect(db.termsAcceptance.upsert).toHaveBeenCalledWith({
        where: {
          userId_termsVersionId: {
            userId: 'user-1',
            termsVersionId: 'terms-2',
          },
        },
        create: {
          userId: 'user-1',
          termsVersionId: 'terms-2',
          ipAddress: '203.0.113.7',
          userAgent: 'x'.repeat(512),
        },
        update: {},
        select: { acceptedAt: true },
      });
    });

    it('refuses an older version with 409', async () => {
      db.termsVersion.count.mockResolvedValue(1);

      await expect(
        acceptTerms('user-1', 'terms-1', evidence),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.termsAcceptance.upsert).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown version, or before any is published', async () => {
      db.termsVersion.count.mockResolvedValue(0);
      await expect(
        acceptTerms('user-1', 'nope', evidence),
      ).rejects.toBeInstanceOf(NotFoundException);

      db.termsVersion.findFirst.mockResolvedValue(null);
      await expect(
        acceptTerms('user-1', 'terms-2', evidence),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('publishTerms', () => {
    it("stores the content's SHA-256 and the key, and is current at once", async () => {
      const content = '# Terms\n\nBe kind. ✓';
      db.termsVersion.create.mockImplementation(
        ({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ id: 'terms-3', publishedAt, ...data }),
      );
      await assertTermsAccepted(existing, new Date(0));
      expect(db.termsVersion.findFirst).toHaveBeenCalledTimes(1);

      const published = await publishTerms('key-1', '2027-01', content);

      expect(published).toMatchObject({
        id: 'terms-3',
        version: '2027-01',
        content,
        contentSha256: createHash('sha256').update(content).digest('hex'),
        publishedByKeyId: 'key-1',
        acceptedCount: 0,
      });
      await assertTermsAccepted(existing, new Date(0));
      expect(db.termsVersion.findFirst).toHaveBeenCalledTimes(2);
    });

    it('audits it under the key, and emails every master account', async () => {
      db.termsVersion.create.mockImplementation(
        ({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ id: 'terms-3', publishedAt, ...data }),
      );
      side.findMasterAccounts.mockResolvedValue([
        { id: 'master-1', name: 'Ada', email: 'ada@cipherion.test' },
        { id: 'master-2', name: 'Grace', email: 'grace@cipherion.test' },
      ]);

      const { contentSha256 } = await publishTerms('key-1', '2027-01', 'Text');

      expect(side.auditEvent).toHaveBeenCalledWith(
        'master-1',
        'terms.published',
        null,
        {
          termsVersionId: 'terms-3',
          version: '2027-01',
          contentSha256,
          keyId: 'key-1',
          keyName: 'Admin dashboard',
        },
      );
      await vi.waitFor(() => expect(side.send).toHaveBeenCalledTimes(2));
      const [email, userId] = side.send.mock.calls[1] as [
        { to: string; text: string },
        string,
      ];
      expect(userId).toBe('master-2');
      expect(email.to).toBe('grace@cipherion.test');
      expect(email.text).toContain('2027-01');
      expect(email.text).toContain('Admin dashboard');
      expect(email.text).not.toContain('Text');
    });

    it('still publishes when the audit row fails', async () => {
      db.termsVersion.create.mockResolvedValue({
        id: 'terms-3',
        version: '2027-01',
        contentSha256: 'abc',
        publishedAt,
      });
      side.auditEvent.mockRejectedValue(new Error('down'));

      await expect(
        publishTerms('key-1', '2027-01', 'x'),
      ).resolves.toMatchObject({ id: 'terms-3' });
    });

    it('refuses a version label that exists with 409, and audits nothing', async () => {
      db.termsVersion.create.mockRejectedValue(uniqueViolation());

      await expect(
        publishTerms('key-1', '2026-12', 'text'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(side.auditEvent).not.toHaveBeenCalled();
      expect(side.findMasterAccounts).not.toHaveBeenCalled();
    });
  });

  it('lists versions with how many accepted each, without the text', async () => {
    db.termsVersion.findMany.mockResolvedValue([
      {
        id: 'terms-2',
        version: '2026-12',
        contentSha256: 'abc',
        publishedAt,
        publishedByKeyId: 'key-1',
        _count: { acceptances: 4 },
      },
    ]);

    await expect(listTerms()).resolves.toEqual([
      {
        id: 'terms-2',
        version: '2026-12',
        contentSha256: 'abc',
        publishedAt,
        publishedByKeyId: 'key-1',
        acceptedCount: 4,
      },
    ]);
    expect(db.termsVersion.findMany.mock.calls[0][0].select).not.toHaveProperty(
      'content',
    );
  });
});
