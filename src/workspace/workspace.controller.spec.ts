import { ServiceUnavailableException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { WorkspaceController } from './workspace.controller.js';

const mocks = vi.hoisted(() => ({
  project: { findMany: vi.fn() },
  group: { findMany: vi.fn() },
  groupInvitation: { findMany: vi.fn() },
  groupDevice: { findMany: vi.fn() },
  deviceEnvelope: { groupBy: vi.fn() },
  device: { findMany: vi.fn() },
  deviceCertificate: { findMany: vi.fn() },
  deviceCertificateNotice: { findMany: vi.fn() },
  accessRefusalNotice: { findMany: vi.fn() },
  deviceFormerGroup: { findMany: vi.fn() },
  keyRotationRecommendation: { findMany: vi.fn() },
  userSettings: { findUnique: vi.fn() },
  accountProfile: { findUnique: vi.fn() },
  user: { findMany: vi.fn() },
}));

vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: {
    project: mocks.project,
    group: mocks.group,
    groupInvitation: mocks.groupInvitation,
    groupDevice: mocks.groupDevice,
    deviceEnvelope: mocks.deviceEnvelope,
    deviceCertificateNotice: mocks.deviceCertificateNotice,
    accessRefusalNotice: mocks.accessRefusalNotice,
    deviceFormerGroup: mocks.deviceFormerGroup,
    keyRotationRecommendation: mocks.keyRotationRecommendation,
    device: mocks.device,
    deviceCertificate: mocks.deviceCertificate,
  },
}));
const plan = vi.hoisted(() => ({ planLimitsFor: vi.fn() }));
vi.mock('../cipseq/plan-limits.js', async (original) => ({
  ...(await original<typeof import('../cipseq/plan-limits.js')>()),
  planLimitsFor: plan.planLimitsFor,
}));
const terms = vi.hoisted(() => ({ pendingTerms: vi.fn() }));
vi.mock('../terms/terms.js', () => terms);

const LIMITS = {
  master: false,
  plan: {
    code: 'free',
    name: 'Free',
    status: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
  },
  seats: null,
  projects: { max: 1, used: 0 },
  groupsPerProject: 2,
  peoplePerGroup: 3,
  devices: { max: 1, used: 0 },
  encryptions: { max: 500, used: 0, resetsAt: new Date('2026-12-01') },
  decryptions: { max: 500, used: 0, resetsAt: new Date('2026-12-01') },
};

// What the user is shown: no `master` field unless they are one.
const { master: _notMaster, ...OWN_LIMITS } = LIMITS;

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    userSettings: mocks.userSettings,
    accountProfile: mocks.accountProfile,
    user: mocks.user,
  },
}));

const date = new Date('2026-11-05T06:36:46.000Z');
const user = {
  id: 'user-1',
  name: 'Ada',
  email: 'ada@cipherion.test',
  emailVerified: true,
  createdAt: date,
  updatedAt: date,
  image: null,
} as AuthUser;

const projectRow = (id: string, adminUserId: string) => ({
  id,
  name: 'Payments',
  description: 'Card and invoice data',
  adminUserId,
  createdAt: date,
  updatedAt: date,
  archivedAt: null as Date | null,
  keys: { currentKeyVersion: 2 },
});

const groupRow = (
  id: string,
  projectId: string,
  members: { userId: string; role: string; createdAt: Date }[],
) => ({
  id,
  projectId,
  name: 'Finance',
  description: 'Invoices and payroll',
  createdAt: date,
  updatedAt: date,
  archivedAt: null as Date | null,
  keys: { currentGdekVersion: 3, updatedAt: date },
  members,
});

// The user's own devices, and the others the workspace names by id.
const setDevices = (own: object[], others: object[] = []) =>
  mocks.device.findMany.mockImplementation(
    ({ where }: { where: { userId?: string } }) =>
      Promise.resolve(where.userId ? own : others),
  );

// The groups the workspace shows, and the others it only names. The first
// lookup, for the projects the user is in through a group, has neither filter.
const setGroups = (shown: object[], others: object[] = []) =>
  mocks.group.findMany.mockImplementation(
    ({ where }: { where: { id?: object; projectId?: object } }) =>
      Promise.resolve(where.id ? others : where.projectId ? shown : []),
  );

const FINANCE = {
  id: 'group-1',
  name: 'Finance',
  project: { id: 'project-1', name: 'Payments' },
};

describe('WorkspaceController', () => {
  const controller = new WorkspaceController();

  beforeEach(() => {
    vi.resetAllMocks();
    plan.planLimitsFor.mockResolvedValue(LIMITS);
    terms.pendingTerms.mockResolvedValue(null);
    mocks.userSettings.findUnique.mockResolvedValue(null);
    mocks.accountProfile.findUnique.mockResolvedValue(null);
    mocks.project.findMany.mockResolvedValue([]);
    mocks.group.findMany.mockResolvedValue([]);
    mocks.groupInvitation.findMany.mockResolvedValue([]);
    mocks.groupDevice.findMany.mockResolvedValue([]);
    mocks.deviceEnvelope.groupBy.mockResolvedValue([]);
    mocks.deviceCertificateNotice.findMany.mockResolvedValue([]);
    mocks.accessRefusalNotice.findMany.mockResolvedValue([]);
    mocks.deviceFormerGroup.findMany.mockResolvedValue([]);
    mocks.keyRotationRecommendation.findMany.mockResolvedValue([]);
    mocks.device.findMany.mockResolvedValue([]);
    mocks.deviceCertificate.findMany.mockResolvedValue([]);
    mocks.user.findMany.mockResolvedValue([]);
  });

  it('shows an invitation received by email, even outside any project', async () => {
    mocks.groupInvitation.findMany.mockResolvedValue([
      {
        id: 'invitation-1',
        invitedByUserId: 'inviter',
        createdAt: date,
        groupId: 'group-1',
      },
    ]);
    setGroups([], [FINANCE]);
    mocks.user.findMany.mockResolvedValue([
      { id: 'inviter', name: 'Grace', email: 'grace@cipherion.test' },
    ]);

    const { notifications } = await controller.get({
      ...user,
      email: 'ADA@cipherion.test',
    });

    expect(mocks.groupInvitation.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.groupInvitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          inviteeEmail: 'ada@cipherion.test',
          status: 'PENDING_ACCEPTANCE',
          group: { archivedAt: null, project: { archivedAt: null } },
        },
      }),
    );
    expect(notifications).toEqual([
      {
        type: 'INVITATION_RECEIVED',
        id: 'invitation-1',
        projectId: 'project-1',
        projectName: 'Payments',
        groupId: 'group-1',
        groupName: 'Finance',
        invitedByName: 'Grace',
        createdAt: date,
      },
    ]);
  });

  it('asks for the terms until they are accepted, in date order', async () => {
    const publishedAt = new Date('2026-12-01T00:00:00.000Z');
    const acceptBy = new Date('2026-12-31T00:00:00.000Z');
    terms.pendingTerms.mockResolvedValue({
      terms: { id: 'terms-2', version: '2026-12', publishedAt },
      acceptBy,
    });
    mocks.groupInvitation.findMany.mockResolvedValue([
      {
        id: 'invitation-1',
        invitedByUserId: 'inviter',
        createdAt: date,
        groupId: 'group-1',
      },
    ]);
    setGroups([], [FINANCE]);

    const { notifications } = await controller.get(user);

    expect(terms.pendingTerms).toHaveBeenCalledWith(user);
    expect(notifications.map(({ type }) => type)).toEqual([
      'TERMS_ACCEPTANCE_REQUIRED',
      'INVITATION_RECEIVED',
    ]);
    expect(notifications[0]).toEqual({
      type: 'TERMS_ACCEPTANCE_REQUIRED',
      id: 'terms-2',
      termsVersion: '2026-12',
      acceptBy,
      createdAt: publishedAt,
    });
  });

  it('gives the project admin approvals, and pending lists to group admins', async () => {
    const invitation = (id: string, status: string) => ({
      id,
      groupId: 'group-1',
      inviteeEmail: 'new@cipherion.test',
      status,
      invitedByUserId: 'acting',
      createdAt: date,
    });
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', user.id),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'project-1', []),
    ]);
    mocks.groupInvitation.findMany
      .mockResolvedValueOnce([
        invitation('approve-me', 'PENDING_APPROVAL'),
        invitation('waiting', 'PENDING_ACCEPTANCE'),
      ])
      .mockResolvedValueOnce([]);
    mocks.user.findMany.mockResolvedValue([
      { id: 'acting', name: 'Grace', email: 'grace@cipherion.test' },
    ]);

    const { projects, notifications } = await controller.get(user);

    expect(notifications.map(({ type, id }) => [type, id])).toEqual([
      ['INVITATION_APPROVAL', 'approve-me'],
    ]);
    expect(notifications[0]).toMatchObject({
      inviteeEmail: 'new@cipherion.test',
      invitedByName: 'Grace',
    });
    const [group] = projects[0].groups;
    expect(group.pendingInvitations.map(({ id }) => id)).toEqual([
      'approve-me',
      'waiting',
    ]);
    expect(group.pendingInvitations[0].projectId).toBe('project-1');
  });

  it('gives the project admin one device request per project, and missing envelopes', async () => {
    const row = (groupId: string, status: string, deviceId = 'dvc_1') => ({
      groupId,
      status,
      createdAt: date,
      reviewedAt: status === 'APPROVED' ? date : null,
      deviceId,
    });
    setDevices(
      [],
      ['dvc_1', 'dvc_old', 'dvc_current'].map((id) => ({
        id,
        name: 'Laptop',
        userId: 'owner',
      })),
    );
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', user.id),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'project-1', []),
      groupRow('group-2', 'project-1', []),
    ]);
    mocks.groupDevice.findMany.mockResolvedValue([
      row('group-1', 'PENDING_APPROVAL'),
      row('group-2', 'PENDING_APPROVAL'),
      row('group-1', 'APPROVED', 'dvc_old'),
      row('group-1', 'APPROVED', 'dvc_current'),
    ]);
    mocks.deviceEnvelope.groupBy.mockResolvedValue([
      {
        groupId: 'group-1',
        deviceId: 'dvc_old',
        _max: { envelopeVersion: 2 },
      },
      {
        groupId: 'group-1',
        deviceId: 'dvc_current',
        _max: { envelopeVersion: 3 },
      },
    ]);
    mocks.user.findMany.mockResolvedValue([
      { id: 'owner', name: 'Linus', email: 'linus@cipherion.test' },
    ]);

    const { projects, notifications } = await controller.get(user);

    expect(notifications).toHaveLength(2);
    expect(notifications).toContainEqual({
      type: 'ENVELOPES_MISSING',
      id: 'group-1',
      projectId: 'project-1',
      projectName: 'Payments',
      groupId: 'group-1',
      groupName: 'Finance',
      failureReason: 'INTERRUPTED',
      missingCount: 1,
      createdAt: date,
    });
    expect(notifications).toContainEqual({
      type: 'DEVICE_APPROVAL',
      id: 'dvc_1',
      projectId: 'project-1',
      projectName: 'Payments',
      deviceId: 'dvc_1',
      deviceName: 'Laptop',
      deviceUserName: 'Linus',
      groups: [
        { id: 'group-1', name: 'Finance' },
        { id: 'group-2', name: 'Finance' },
      ],
      createdAt: date,
    });
    expect(projects[0].groups[0].devices).toContainEqual({
      deviceId: 'dvc_current',
      name: 'Laptop',
      userId: 'owner',
      status: 'APPROVED',
      approvedAt: date,
      latestEnvelopeVersion: 3,
    });
    expect(projects[0].groups[0].devices).toContainEqual(
      expect.objectContaining({
        deviceId: 'dvc_1',
        status: 'PENDING_APPROVAL',
        approvedAt: null,
      }),
    );
  });

  describe('envelope job notifications', () => {
    const setUp = (job: Record<string, unknown> | null, missing = true) => {
      mocks.project.findMany.mockResolvedValue([
        projectRow('project-1', user.id),
      ]);
      mocks.group.findMany.mockResolvedValue([
        { ...groupRow('group-1', 'project-1', []), envelopeJob: job },
      ]);
      mocks.groupDevice.findMany.mockResolvedValue([
        {
          groupId: 'group-1',
          status: 'APPROVED',
          createdAt: date,
          reviewedAt: date,
          deviceId: 'dvc_1',
        },
      ]);
      setDevices([], [{ id: 'dvc_1', name: 'Laptop', userId: 'owner' }]);
      mocks.deviceEnvelope.groupBy.mockResolvedValue([
        {
          groupId: 'group-1',
          deviceId: 'dvc_1',
          _max: { envelopeVersion: missing ? 2 : 3 },
        },
      ]);
    };
    const job = {
      kind: 'ROTATION',
      gdekVersion: 3,
      status: 'RUNNING',
      failureReason: null,
      envelopeCount: 1,
      startedAt: date,
      lastActiveAt: new Date(),
      finishedAt: null,
      dismissedAt: null,
    };
    const notificationsOf = async () =>
      (await controller.get(user)).notifications;

    it('shows a running job as in progress, without asking to resume', async () => {
      setUp(job);

      await expect(notificationsOf()).resolves.toEqual([
        expect.objectContaining({
          type: 'ENVELOPES_IN_PROGRESS',
          jobKind: 'ROTATION',
          missingCount: 1,
          createdAt: date,
        }),
      ]);
    });

    it('asks to resume a job that stopped, with the reason', async () => {
      setUp({ ...job, status: 'FAILED', failureReason: 'KMS_UNAVAILABLE' });

      await expect(notificationsOf()).resolves.toEqual([
        expect.objectContaining({
          type: 'ENVELOPES_MISSING',
          jobKind: 'ROTATION',
          failureReason: 'KMS_UNAVAILABLE',
          missingCount: 1,
        }),
      ]);
    });

    it('treats a running job that stopped updating as interrupted', async () => {
      setUp({ ...job, lastActiveAt: new Date(Date.now() - 3 * 60 * 1000) });

      await expect(notificationsOf()).resolves.toEqual([
        expect.objectContaining({
          type: 'ENVELOPES_MISSING',
          jobKind: 'ROTATION',
          failureReason: 'INTERRUPTED',
        }),
      ]);
    });

    it('treats missing envelopes with no job for this version as interrupted', async () => {
      setUp({ ...job, gdekVersion: 2, status: 'COMPLETED', finishedAt: date });

      const [notification] = await notificationsOf();

      expect(notification).toMatchObject({
        type: 'ENVELOPES_MISSING',
        failureReason: 'INTERRUPTED',
      });
      expect(notification.jobKind).toBeUndefined();
    });

    it('keeps a completed job showing until it is dismissed', async () => {
      const finished = { ...job, status: 'COMPLETED', finishedAt: date };

      setUp(finished, false);
      await expect(notificationsOf()).resolves.toEqual([
        expect.objectContaining({
          type: 'ENVELOPES_COMPLETED',
          jobKind: 'ROTATION',
          envelopeCount: 1,
          createdAt: date,
        }),
      ]);

      setUp({ ...finished, dismissedAt: new Date() }, false);
      await expect(notificationsOf()).resolves.toEqual([]);
    });

    it('never shows a stopped job once nothing is missing', async () => {
      setUp({ ...job, status: 'FAILED', failureReason: 'INTERRUPTED' }, false);

      await expect(notificationsOf()).resolves.toEqual([]);
    });
  });

  it('dates missing envelopes from the rotation or a later approval, not when the device joined', async () => {
    const joined = new Date('2026-01-01T00:00:00.000Z');
    const approvedEarlier = new Date('2026-03-01T00:00:00.000Z');
    const approvedLater = new Date('2026-11-06T00:00:00.000Z');
    const approvedLatest = new Date('2026-11-06T01:00:00.000Z');
    const row = (groupId: string, deviceId: string, reviewedAt: Date) => ({
      groupId,
      status: 'APPROVED',
      createdAt: joined,
      reviewedAt,
      deviceId,
    });
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', user.id),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('rotated', 'project-1', []),
      groupRow('approved', 'project-1', []),
    ]);
    mocks.groupDevice.findMany.mockResolvedValue([
      row('rotated', 'dvc_1', approvedEarlier),
      row('approved', 'dvc_2', approvedLatest),
      row('approved', 'dvc_3', approvedLater),
    ]);

    const { notifications } = await controller.get(user);

    const missingSince = (groupId: string) =>
      notifications.find((found) => found.groupId === groupId)?.createdAt;
    expect(missingSince('rotated')).toEqual(date);
    expect(missingSince('approved')).toEqual(approvedLater);
  });

  it("lists the user's devices with each group's newest status", async () => {
    setDevices([
      {
        id: 'dvc_1',
        name: 'Laptop',
        status: 'ACTIVE',
        createdAt: date,
        revokedAt: null,
      },
    ]);
    mocks.groupDevice.findMany.mockResolvedValue([
      {
        deviceId: 'dvc_1',
        groupId: 'group-1',
        status: 'PENDING_APPROVAL',
        reviewedAt: null,
        revokedAt: null,
      },
      {
        deviceId: 'dvc_1',
        groupId: 'group-1',
        status: 'REVOKED',
        reviewedAt: date,
        revokedAt: date,
      },
    ]);
    setGroups([], [FINANCE]);

    const { devices } = await controller.get(user);

    expect(mocks.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: user.id, deletedAt: null } }),
    );
    // Only live groups, newest first: earlier rows are history.
    expect(mocks.groupDevice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deviceId: { in: ['dvc_1'] },
          group: { archivedAt: null, project: { archivedAt: null } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(devices[0].groups).toEqual([
      {
        projectId: 'project-1',
        groupId: 'group-1',
        groupName: 'Finance',
        status: 'PENDING_APPROVAL',
        approvedAt: null,
        revokedAt: null,
      },
    ]);
    expect(devices[0].revokedAt).toBeNull();
    expect(devices[0].certificate).toBeNull();
  });

  it('gives when a device was approved and revoked, per group and everywhere', async () => {
    const approved = new Date('2026-11-01T00:00:00.000Z');
    const revoked = new Date('2026-11-05T00:00:00.000Z');
    const row = (groupId: string, status: string, reviewedAt: Date | null) => ({
      deviceId: 'dvc_1',
      groupId,
      status,
      reviewedAt,
      revokedAt: status === 'REVOKED' ? revoked : null,
    });
    const rows = [
      row('approved', 'APPROVED', approved),
      row('revoked-after-approval', 'REVOKED', approved),
      row('revoked-while-pending', 'REVOKED', null),
      row('rejected', 'REJECTED', approved),
    ];
    setDevices([
      {
        id: 'dvc_1',
        name: 'Laptop',
        status: 'REVOKED',
        createdAt: date,
        revokedAt: revoked,
      },
    ]);
    mocks.groupDevice.findMany.mockResolvedValue(rows);
    setGroups(
      [],
      rows.map(({ groupId }) => ({ ...FINANCE, id: groupId })),
    );

    const { devices } = await controller.get(user);

    expect(devices[0].revokedAt).toEqual(revoked);
    expect(
      devices[0].groups.map(({ groupId, approvedAt, revokedAt }) => [
        groupId,
        approvedAt,
        revokedAt,
      ]),
    ).toEqual([
      ['approved', approved, null],
      ['revoked-after-approval', approved, revoked],
      ['revoked-while-pending', null, revoked],
      ['rejected', null, null],
    ]);
  });

  it.each([
    ['ACTIVE', {}],
    ['SUPERSEDED', { supersededAt: date }],
    ['REVOKED', { supersededAt: date, revokedAt: date }],
    ['EXPIRED', { notAfter: new Date(Date.now() - 1000) }],
  ])("reports a device's latest certificate as %s", async (state, change) => {
    const notAfter = new Date(Date.now() + 60_000);
    setDevices([
      { id: 'dvc_1', name: 'Laptop', status: 'ACTIVE', createdAt: date },
    ]);
    const certificate = {
      deviceId: 'dvc_1',
      serialNumber: 'abc',
      notAfter,
      supersededAt: null,
      revokedAt: null,
    };
    // Newest first, so the second one doesn't count.
    mocks.deviceCertificate.findMany.mockResolvedValue([
      { ...certificate, ...change },
      { ...certificate, serialNumber: 'older', revokedAt: date },
    ]);

    const { devices } = await controller.get(user);

    expect(devices[0].certificate).toMatchObject({
      serialNumber: 'abc',
      state,
    });
    expect(JSON.stringify(devices)).not.toMatch(/PRIVATE KEY|certificatePem/);
  });

  describe('refused access', () => {
    const later = new Date('2026-11-06T08:00:00.000Z');
    const device = { name: 'Old laptop', os: 'WINDOWS', userId: 'user-2' };

    beforeEach(() => {
      setDevices([], [{ ...device, id: 'dvc_2', lostAt: later }]);
      setGroups([], [FINANCE]);
      mocks.user.findMany.mockResolvedValue([
        { id: 'user-2', name: 'Grace', email: 'g@x.test', image: null },
      ]);
    });

    it('shows open alerts for live groups and about own devices, with the attempt count', async () => {
      mocks.accessRefusalNotice.findMany.mockResolvedValue([
        {
          id: 'notice-1',
          reason: 'NOT_APPROVED_FOR_GROUP',
          deviceId: 'dvc_2',
          groupId: 'group-1',
          attemptCount: 3,
          createdAt: date,
          lastAttemptAt: later,
        },
        {
          id: 'notice-2',
          reason: 'DEVICE_REMOVED',
          deviceId: 'dvc_1',
          groupId: null,
          attemptCount: 1,
          createdAt: date,
          lastAttemptAt: date,
        },
      ]);
      setDevices(
        [{ id: 'dvc_1', name: 'Mine', status: 'ACTIVE', createdAt: date }],
        [{ ...device, id: 'dvc_2', lostAt: null }],
      );

      const { notifications } = await controller.get(user);

      expect(mocks.accessRefusalNotice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            recipientUserId: user.id,
            dismissedAt: null,
            OR: [
              { groupId: null },
              { group: { archivedAt: null, project: { archivedAt: null } } },
            ],
          },
        }),
      );
      expect(notifications).toEqual(
        expect.arrayContaining([
          {
            type: 'ACCESS_REFUSED',
            id: 'notice-1',
            refusalReason: 'NOT_APPROVED_FOR_GROUP',
            deviceId: 'dvc_2',
            deviceName: 'Old laptop',
            deviceOs: 'WINDOWS',
            deviceUserName: 'Grace',
            projectId: 'project-1',
            projectName: 'Payments',
            groupId: 'group-1',
            groupName: 'Finance',
            attemptCount: 3,
            lastAttemptAt: later,
            createdAt: date,
          },
          expect.objectContaining({
            type: 'ACCESS_REFUSED',
            id: 'notice-2',
            refusalReason: 'DEVICE_REMOVED',
            deviceName: 'Mine',
            attemptCount: 1,
          }),
        ]),
      );
      expect(
        notifications.find(({ id }) => id === 'notice-2'),
      ).not.toHaveProperty('groupId');
    });

    it('shows a lost-device report nobody has acted on as DEVICE_LOST, with no count', async () => {
      mocks.accessRefusalNotice.findMany.mockResolvedValue([
        {
          id: 'notice-3',
          reason: 'DEVICE_LOST',
          deviceId: 'dvc_2',
          groupId: 'group-1',
          attemptCount: 0,
          createdAt: date,
          lastAttemptAt: null,
        },
      ]);

      const { notifications } = await controller.get(user);

      expect(notifications).toEqual([
        expect.objectContaining({
          type: 'DEVICE_LOST',
          id: 'notice-3',
          refusalReason: 'DEVICE_LOST',
          groupId: 'group-1',
        }),
      ]);
      expect(notifications[0]).not.toHaveProperty('attemptCount');
    });

    it('recommends a rotation to the project admin while the key is still the lost device’s', async () => {
      mocks.project.findMany.mockResolvedValue([
        projectRow('project-1', user.id),
      ]);
      // Both at version 3.
      setGroups([
        groupRow('group-1', 'project-1', []),
        groupRow('group-2', 'project-1', []),
      ]);
      mocks.deviceFormerGroup.findMany.mockResolvedValue([
        { deviceId: 'dvc_2', groupId: 'group-1', keyVersion: 3 },
        // Rotated since: nothing to recommend.
        { deviceId: 'dvc_2', groupId: 'group-2', keyVersion: 2 },
      ]);

      const { notifications } = await controller.get(user);

      expect(mocks.deviceFormerGroup.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            keyVersion: { not: null },
            rotationDismissedAt: null,
            device: { lostAt: { not: null } },
            group: {
              projectId: { in: ['project-1'] },
              archivedAt: null,
              project: { archivedAt: null },
            },
          },
        }),
      );
      expect(
        notifications.filter(({ type }) => type === 'KEY_ROTATION_RECOMMENDED'),
      ).toEqual([
        {
          type: 'KEY_ROTATION_RECOMMENDED',
          id: 'dvc_2',
          projectId: 'project-1',
          projectName: 'Payments',
          groupId: 'group-1',
          groupName: 'Finance',
          deviceId: 'dvc_2',
          deviceName: 'Old laptop',
          deviceOs: 'WINDOWS',
          deviceUserName: 'Grace',
          keyVersion: 3,
          rotationReason: 'DEVICE_LOST',
          createdAt: later,
        },
      ]);
    });

    it('recommends a rotation after a revocation, one per group and device, the lost one winning', async () => {
      mocks.project.findMany.mockResolvedValue([
        projectRow('project-1', user.id),
      ]);
      setGroups([
        {
          ...groupRow('group-1', 'project-1', []),
          keys: { currentGdekVersion: 2, updatedAt: date },
        },
      ]);
      const revokedAt = new Date('2026-12-16T09:00:00Z');
      const lostAt = new Date('2026-12-16T10:00:00Z');
      setDevices(
        [],
        ['dvc_a', 'dvc_b', 'dvc_c'].map((id) => ({
          id,
          name: id,
          os: 'MACOS',
          userId: 'user-2',
          lostAt: id === 'dvc_c' ? lostAt : null,
        })),
      );
      const revoked = (
        deviceId: string,
        reason: string,
        keyVersion: number,
      ) => ({
        deviceId,
        groupId: 'group-1',
        keyVersion,
        reason,
        createdAt: revokedAt,
      });
      mocks.keyRotationRecommendation.findMany.mockResolvedValue([
        revoked('dvc_a', 'MEMBER_REMOVED', 2),
        // Rotated since.
        revoked('dvc_b', 'DEVICE_REVOKED', 1),
        // Also reported lost: one notification, as lost.
        revoked('dvc_c', 'DEVICE_DELETED', 2),
      ]);
      mocks.deviceFormerGroup.findMany.mockResolvedValue([
        { deviceId: 'dvc_c', groupId: 'group-1', keyVersion: 2 },
      ]);

      const { notifications } = await controller.get(user);

      expect(mocks.keyRotationRecommendation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            projectId: { in: ['project-1'] },
            dismissedAt: null,
            group: { archivedAt: null, project: { archivedAt: null } },
          },
        }),
      );
      expect(
        notifications
          .filter(({ type }) => type === 'KEY_ROTATION_RECOMMENDED')
          .map(({ deviceId, rotationReason, keyVersion, createdAt }) => ({
            deviceId,
            rotationReason,
            keyVersion,
            createdAt,
          })),
      ).toEqual([
        // Newest first, like every notification.
        {
          deviceId: 'dvc_c',
          rotationReason: 'DEVICE_LOST',
          keyVersion: 2,
          createdAt: lostAt,
        },
        {
          deviceId: 'dvc_a',
          rotationReason: 'MEMBER_REMOVED',
          keyVersion: 2,
          createdAt: revokedAt,
        },
      ]);
    });

    it('asks for no rotation candidates when the user admins no project', async () => {
      await controller.get(user);

      expect(mocks.deviceFormerGroup.findMany).not.toHaveBeenCalled();
      expect(mocks.keyRotationRecommendation.findMany).not.toHaveBeenCalled();
    });
  });

  it('shows an issued certificate notice, without reading the settings for it', async () => {
    setDevices([
      { id: 'dvc_1', name: 'Laptop', status: 'ACTIVE', createdAt: date },
    ]);
    mocks.deviceCertificateNotice.findMany.mockResolvedValue([
      {
        id: 'notice-1',
        kind: 'ENROL',
        deviceId: 'dvc_1',
        serialNumber: 'abc',
        createdAt: date,
      },
    ]);

    const { notifications } = await controller.get(user);

    expect(mocks.deviceCertificateNotice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: user.id, dismissedAt: null },
      }),
    );
    expect(notifications).toEqual([
      {
        type: 'DEVICE_CERTIFICATE_ISSUED',
        id: 'notice-1',
        deviceId: 'dvc_1',
        deviceName: 'Laptop',
        certificateOperation: 'ENROL',
        serialNumber: 'abc',
        createdAt: date,
      },
    ]);
  });

  it('gives an acting admin the pending lists but no approvals', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', 'someone-else'),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'project-1', [
        { userId: user.id, role: 'ACTING_ADMIN', createdAt: date },
      ]),
    ]);
    mocks.groupInvitation.findMany
      .mockResolvedValueOnce([
        {
          id: 'mine',
          groupId: 'group-1',
          inviteeEmail: 'new@cipherion.test',
          status: 'PENDING_APPROVAL',
          invitedByUserId: user.id,
          createdAt: date,
        },
      ])
      .mockResolvedValueOnce([]);

    const { projects, notifications } = await controller.get(user);

    expect(notifications).toEqual([]);
    expect(projects[0].groups[0].pendingInvitations).toHaveLength(1);
  });

  it('asks a plain member for no pending lists', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', 'someone-else'),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'project-1', [
        { userId: user.id, role: 'MEMBER', createdAt: date },
      ]),
    ]);

    const { projects } = await controller.get(user);

    expect(mocks.groupDevice.findMany).not.toHaveBeenCalled();
    expect(mocks.deviceEnvelope.groupBy).not.toHaveBeenCalled();
    expect(mocks.groupInvitation.findMany).toHaveBeenCalledTimes(1);
    expect(projects[0].groups[0].pendingInvitations).toEqual([]);
    expect(projects[0].groups[0].devices).toEqual([]);
  });

  it('gives a new user default settings and nothing else', async () => {
    await expect(controller.get(user)).resolves.toEqual({
      profile: {
        id: user.id,
        name: 'Ada',
        email: 'ada@cipherion.test',
        emailVerified: true,
        image: null,
        createdAt: date,
      },
      settings: { timezone: 'UTC', locale: 'en', securityAlerts: true },
      account: { accountType: null, companyName: null, limits: OWN_LIMITS },
      projects: [],
      devices: [],
      notifications: [],
    });
    expect(mocks.user.findMany).not.toHaveBeenCalled();
  });

  it('looks up nothing it has no ids for', async () => {
    await controller.get(user);

    // Only which groups the user is in.
    expect(mocks.group.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.groupDevice.findMany).not.toHaveBeenCalled();
    expect(mocks.deviceCertificate.findMany).not.toHaveBeenCalled();
    // The user's own devices only.
    expect(mocks.device.findMany).toHaveBeenCalledTimes(1);
  });

  it('looks up no device or group it has already loaded', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('project-1', user.id),
    ]);
    setGroups([groupRow('group-1', 'project-1', [])]);
    setDevices([
      { id: 'dvc_1', name: 'Laptop', status: 'ACTIVE', createdAt: date },
    ]);
    mocks.groupDevice.findMany.mockResolvedValue([
      {
        deviceId: 'dvc_1',
        groupId: 'group-1',
        status: 'APPROVED',
        createdAt: date,
        reviewedAt: date,
        revokedAt: null,
      },
    ]);

    const { projects, devices } = await controller.get(user);

    expect(projects[0].groups[0].devices[0]).toMatchObject({
      name: 'Laptop',
      userId: user.id,
    });
    expect(devices[0].groups[0]).toMatchObject({
      groupName: 'Finance',
      projectId: 'project-1',
    });
    expect(mocks.device.findMany).toHaveBeenCalledTimes(1);
    // Which groups the user is in, then the groups to show.
    expect(mocks.group.findMany).toHaveBeenCalledTimes(2);
  });

  it('gives the plan its live projects and active devices, without counting them again', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('mine', user.id),
      { ...projectRow('archived', user.id), archivedAt: date },
      projectRow('not-mine', 'someone-else'),
    ]);
    setDevices([
      { id: 'dvc_1', status: 'ACTIVE', createdAt: date },
      { id: 'dvc_2', status: 'REVOKED', createdAt: date },
    ]);

    await controller.get(user);

    const { loadUsed, recent } = plan.planLimitsFor.mock.calls[0][2];
    expect(recent).toBe(true);
    await expect(loadUsed()).resolves.toEqual({ projects: 1, devices: 1 });
  });

  it('returns the account type once, at the top level', async () => {
    mocks.accountProfile.findUnique.mockResolvedValue({
      accountType: 'COMPANY',
      companyName: 'Acme Labs',
      createdAt: date,
    });

    const workspace = await controller.get(user);

    // Users are never told master accounts exist: no `master` field here.

    expect(workspace.account).toEqual({
      accountType: 'COMPANY',
      companyName: 'Acme Labs',
      limits: OWN_LIMITS,
    });
    expect(workspace.account.limits).not.toHaveProperty('master');
    expect(plan.planLimitsFor).toHaveBeenCalledWith(user, expect.any(Date), {
      loadUsed: expect.any(Function),
      recent: true,
    });
    expect(workspace.profile).not.toHaveProperty('accountType');
    expect(workspace.settings).not.toHaveProperty('accountType');
    expect(mocks.accountProfile.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: user.id } }),
    );
  });

  it("shows a master its own flag, and an unlimited plan that doesn't say master", async () => {
    plan.planLimitsFor.mockResolvedValue({
      ...LIMITS,
      master: true,
      plan: { ...LIMITS.plan, code: 'master', name: 'Master' },
    });

    const { account } = await controller.get(user);

    expect(account.limits.master).toBe(true);
    expect(account.limits.plan).toMatchObject({
      code: 'unlimited',
      name: 'Unlimited',
    });
    // Only its own flag: no plan or name says master.
    expect(JSON.stringify(account)).not.toMatch(/:"master"|Master/);
  });

  it('only asks for projects the user belongs to, and for their groups or all if admin', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('admin-project', user.id),
      projectRow('member-project', 'someone-else'),
    ]);
    mocks.group.findMany.mockResolvedValueOnce([
      { projectId: 'member-project' },
      { projectId: 'member-project' },
    ]);

    await controller.get(user);

    expect(mocks.group.findMany).toHaveBeenNthCalledWith(1, {
      where: { archivedAt: null, members: { some: { userId: user.id } } },
      select: { projectId: true },
    });
    // Live projects they're part of, plus their own archived ones.
    expect(mocks.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { adminUserId: user.id, deletedAt: null },
            { id: { in: ['member-project'] }, archivedAt: null },
          ],
        },
      }),
    );
    // A member sees only live groups; the admin sees archived ones too.
    expect(mocks.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: null,
          projectId: { in: ['admin-project', 'member-project'] },
          OR: [
            { projectId: { in: ['admin-project'] } },
            { archivedAt: null, members: { some: { userId: user.id } } },
          ],
        },
      }),
    );
  });

  it('shows archived items with archivedAt, and raises nothing from them', async () => {
    mocks.project.findMany.mockResolvedValue([
      { ...projectRow('archived-project', user.id), archivedAt: date },
    ]);
    mocks.group.findMany.mockResolvedValue([
      {
        ...groupRow('group-1', 'archived-project', []),
        envelopeJob: {
          kind: 'ROTATION',
          gdekVersion: 1,
          status: 'COMPLETED',
          failureReason: null,
          envelopeCount: 2,
          startedAt: date,
          lastActiveAt: date,
          finishedAt: date,
          dismissedAt: null,
        },
      },
    ]);

    const { projects, notifications } = await controller.get(user);

    expect(projects[0].archivedAt).toEqual(date);
    expect(projects[0].groups[0].id).toBe('group-1');
    expect(notifications).toEqual([]);
    // Open invitations and device approvals aren't loaded for archived groups.
    expect(mocks.groupInvitation.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.groupDevice.findMany).not.toHaveBeenCalled();
  });

  it('nests groups and members, with names from the auth database', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('member-project', 'someone-else'),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'member-project', [
        { userId: user.id, role: 'MEMBER', createdAt: date },
        { userId: 'gone', role: 'ADMIN', createdAt: date },
      ]),
    ]);
    mocks.user.findMany.mockResolvedValue([
      {
        id: user.id,
        name: 'Ada',
        email: 'ada@cipherion.test',
        image: 'https://cdn.example.com/ada.png',
      },
    ]);

    const { projects } = await controller.get(user);

    expect(mocks.user.findMany).toHaveBeenCalledWith({
      where: { id: { in: [user.id, 'gone'] } },
      select: { id: true, name: true, email: true, image: true },
    });
    expect(projects[0].role).toBe('MEMBER');
    expect(projects[0].keyVersion).toBe(2);
    expect(projects[0].groups[0]).toMatchObject({
      id: 'group-1',
      role: 'MEMBER',
      gdekVersion: 3,
      members: [
        {
          userId: user.id,
          role: 'MEMBER',
          name: 'Ada',
          email: 'ada@cipherion.test',
          image: 'https://cdn.example.com/ada.png',
        },
        {
          userId: 'gone',
          role: 'ADMIN',
          name: null,
          email: null,
          image: null,
        },
      ],
    });
  });

  it('shows the project admin as admin of every group', async () => {
    mocks.project.findMany.mockResolvedValue([
      projectRow('admin-project', user.id),
    ]);
    mocks.group.findMany.mockResolvedValue([
      groupRow('group-1', 'admin-project', []),
    ]);

    const { projects } = await controller.get(user);

    expect(projects[0].groups[0].role).toBe('ADMIN');
  });

  it('never selects wrapped keys or salts', async () => {
    setDevices([
      { id: 'dvc_1', name: 'Laptop', status: 'ACTIVE', createdAt: date },
    ]);
    await controller.get(user);

    const selects = JSON.stringify([
      mocks.project.findMany.mock.calls,
      mocks.group.findMany.mock.calls,
      mocks.device.findMany.mock.calls,
      mocks.groupDevice.findMany.mock.calls,
      mocks.deviceCertificate.findMany.mock.calls,
    ]);
    expect(selects).not.toMatch(
      /wrapped|salt|envelopeJson|publicKey|certificatePem/i,
    );
  });

  it.each(['project', 'userSettings', 'accountProfile'] as const)(
    'answers 503 when the %s query fails',
    async (model) => {
      const query = {
        project: mocks.project.findMany,
        userSettings: mocks.userSettings.findUnique,
        accountProfile: mocks.accountProfile.findUnique,
      }[model];
      query.mockRejectedValue(new Error('connection refused'));

      await expect(controller.get(user)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    },
  );
});
