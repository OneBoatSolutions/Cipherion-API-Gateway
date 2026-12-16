const { auth, cipseq, limits, alerts } = vi.hoisted(() => ({
  auth: {
    user: { findUnique: vi.fn() },
    accountProfile: { findUnique: vi.fn() },
    session: { findFirst: vi.fn() },
    termsAcceptance: { findFirst: vi.fn() },
  },
  cipseq: {
    subscription: { findFirst: vi.fn() },
    billingInvoice: { findMany: vi.fn() },
    project: { findMany: vi.fn() },
    groupMember: { findMany: vi.fn() },
    device: { findMany: vi.fn() },
    envelopeDelivery: { findFirst: vi.fn(), count: vi.fn() },
  },
  limits: vi.fn(),
  alerts: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: auth }));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: cipseq }));
vi.mock('../billing/alerts.js', () => ({ listAlerts: alerts }));
vi.mock('../cipseq/plan-limits.js', () => ({
  isMaster: () => false,
  planLimitsFor: limits,
}));

import { NotFoundException } from '@nestjs/common';
import { userProfile } from './user-profile.js';

const now = new Date('2026-12-16T12:00:00.000Z');
const USER = {
  id: 'user-1',
  name: 'Ada',
  email: 'ada@cipherion.test',
  emailVerified: true,
  image: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('userProfile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user.findUnique.mockResolvedValue(USER);
    auth.accountProfile.findUnique.mockResolvedValue({
      accountType: 'COMPANY',
      companyName: 'Acme',
    });
    auth.session.findFirst.mockResolvedValue({
      createdAt: new Date('2026-12-15T09:00:00.000Z'),
    });
    auth.termsAcceptance.findFirst.mockResolvedValue({
      acceptedAt: new Date('2026-12-02T00:00:00.000Z'),
      termsVersion: { version: '2026-12' },
    });
    limits.mockResolvedValue({ master: false, plan: { code: 'business' } });
    alerts.mockResolvedValue([]);
    cipseq.subscription.findFirst.mockResolvedValue({
      id: 'sub-1',
      status: 'ACTIVE',
      collection: 'INVOICE',
      seats: 10,
      nextSeats: 8,
      currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2027-01-01T00:00:00.000Z'),
      cancelAtPeriodEnd: false,
      price: { plan: { code: 'business', name: 'Business' } },
    });
    cipseq.billingInvoice.findMany.mockResolvedValue([]);
    cipseq.project.findMany.mockResolvedValue([
      { id: 'p-1', name: 'Payments', archivedAt: null },
    ]);
    cipseq.groupMember.findMany.mockResolvedValue([
      {
        role: 'ADMIN',
        group: {
          id: 'g-1',
          name: 'Finance',
          archivedAt: null,
          project: { id: 'p-1', name: 'Payments', archivedAt: null },
        },
      },
      {
        role: 'MEMBER',
        group: {
          id: 'g-2',
          name: 'Ops',
          archivedAt: null,
          project: {
            id: 'p-2',
            name: 'Elsewhere',
            archivedAt: new Date('2026-12-10T00:00:00.000Z'),
          },
        },
      },
    ]);
    cipseq.device.findMany.mockResolvedValue([
      {
        id: 'dvc_1',
        name: 'Laptop',
        os: 'WINDOWS',
        status: 'ACTIVE',
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
        revokedAt: null,
      },
    ]);
    cipseq.envelopeDelivery.findFirst.mockResolvedValue({
      createdAt: new Date('2026-12-16T08:00:00.000Z'),
    });
    cipseq.envelopeDelivery.count.mockResolvedValue(42);
  });

  it('answers 404 for an unknown user', async () => {
    auth.user.findUnique.mockResolvedValue(null);
    await expect(userProfile('nobody', now)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('puts together who they are, their plan, billing, CipSeq and activity', async () => {
    const profile = await userProfile('user-1', now);

    expect(profile).toMatchObject({
      ...USER,
      accountType: 'COMPANY',
      companyName: 'Acme',
      master: false,
      limits: { plan: { code: 'business' } },
      billing: {
        subscription: {
          id: 'sub-1',
          planCode: 'business',
          planName: 'Business',
          seats: 10,
          nextSeats: 8,
        },
        unpaidInvoices: [],
        openAlerts: [],
      },
      activity: {
        lastSignInAt: new Date('2026-12-15T09:00:00.000Z'),
        lastOperationAt: new Date('2026-12-16T08:00:00.000Z'),
        operationsLast30Days: 42,
        termsAccepted: {
          version: '2026-12',
          acceptedAt: new Date('2026-12-02T00:00:00.000Z'),
        },
      },
    });
    // Administered first; a project reached through a group follows, once.
    expect(profile.cipseq.projects).toEqual([
      { id: 'p-1', name: 'Payments', admin: true, archived: false },
      { id: 'p-2', name: 'Elsewhere', admin: false, archived: true },
    ]);
    expect(profile.cipseq.groups[1]).toEqual({
      projectId: 'p-2',
      projectName: 'Elsewhere',
      groupId: 'g-2',
      groupName: 'Ops',
      role: 'MEMBER',
      archived: true,
    });
    expect(profile.cipseq.devices).toHaveLength(1);
    expect(alerts).toHaveBeenCalledWith('open', 'user-1');
    // The last 30 days.
    expect(cipseq.envelopeDelivery.count).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        createdAt: { gte: new Date('2026-11-16T12:00:00.000Z') },
      },
    });
  });

  it('never includes the phone number', async () => {
    const profile = await userProfile('user-1', now);
    expect(JSON.stringify(profile)).not.toMatch(/phone/i);
  });

  it('is empty where nothing exists yet', async () => {
    auth.accountProfile.findUnique.mockResolvedValue(null);
    auth.session.findFirst.mockResolvedValue(null);
    auth.termsAcceptance.findFirst.mockResolvedValue(null);
    cipseq.subscription.findFirst.mockResolvedValue(null);
    cipseq.project.findMany.mockResolvedValue([]);
    cipseq.groupMember.findMany.mockResolvedValue([]);
    cipseq.device.findMany.mockResolvedValue([]);
    cipseq.envelopeDelivery.findFirst.mockResolvedValue(null);
    cipseq.envelopeDelivery.count.mockResolvedValue(0);

    await expect(userProfile('user-1', now)).resolves.toMatchObject({
      accountType: null,
      companyName: null,
      billing: { subscription: null },
      cipseq: { projects: [], groups: [], devices: [] },
      activity: {
        lastSignInAt: null,
        lastOperationAt: null,
        operationsLast30Days: 0,
        termsAccepted: null,
      },
    });
  });
});
