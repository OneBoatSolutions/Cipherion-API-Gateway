import type { DevicePeer } from '../engine/device-peer.js';
import {
  type AccessAlert,
  noteRemovedDeviceAttempt,
  recordGroupRefusal,
  recordRemovedDeviceRefusal,
  sendAccessAlerts,
} from './access-refusals.js';
import type { CipSeqTransaction } from './device-lock.js';

const mocks = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  accessRefusal: { create: vi.fn(), createMany: vi.fn() },
  accessRefusalNotice: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  auditEvent: { create: vi.fn() },
  group: { findMany: vi.fn() },
  groupDevice: { findMany: vi.fn() },
  deviceEnvelope: { groupBy: vi.fn() },
  deviceFormerGroup: { findMany: vi.fn() },
  deviceCertificate: { findUnique: vi.fn() },
  device: { findUnique: vi.fn(), findMany: vi.fn() },
}));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: mocks }));

const auth = vi.hoisted(() => ({ user: { findMany: vi.fn() } }));
vi.mock('../lib/prisma.js', () => ({ prisma: auth }));

const rateLimit = vi.hoisted(() => ({ countInWindow: vi.fn() }));
vi.mock('../lib/rate-limit.js', () => rateLimit);

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../lib/mailer.js', () => ({ mailer: mail }));

const tx = mocks as unknown as CipSeqTransaction;
const deviceId = 'dvc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const groupId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const itemHash = 'ih1.GsrWLAgyaOF6B9rk1TuEYFgw8ulLQvJ37QIgpKNmoJI';

const adminsOf = (id: string, adminUserId: string, acting: string[] = []) => ({
  id,
  project: { adminUserId },
  members: acting.map((userId) => ({ userId })),
});

// Lets the fire-and-forget email step finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('access refusals', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.$transaction.mockImplementation(
      (work: (client: unknown) => Promise<unknown>) => work(mocks),
    );
    mocks.accessRefusalNotice.findFirst.mockResolvedValue(null);
    mocks.group.findMany.mockResolvedValue([]);
    mocks.groupDevice.findMany.mockResolvedValue([]);
    mocks.deviceEnvelope.groupBy.mockResolvedValue([]);
    mocks.deviceFormerGroup.findMany.mockResolvedValue([]);
    mocks.device.findMany.mockResolvedValue([]);
    auth.user.findMany.mockResolvedValue([]);
  });

  describe('recordGroupRefusal', () => {
    const refusal = {
      userId: 'member-1',
      deviceId,
      groupId,
      projectId,
      operation: 'DECRYPT' as const,
      itemHash,
      certificateSerial: 'abc',
    };

    it('records the attempt, audits it without the item hash, and alerts the project admin and acting admin', async () => {
      mocks.group.findMany.mockResolvedValue([
        adminsOf(groupId, 'admin-1', ['acting-1']),
      ]);

      const alerts = await recordGroupRefusal(tx, refusal);

      expect(mocks.accessRefusal.create).toHaveBeenCalledWith({
        data: {
          reason: 'NOT_APPROVED_FOR_GROUP',
          userId: 'member-1',
          deviceId,
          groupId,
          projectId,
          operation: 'DECRYPT',
          itemHash,
          certificateSerial: 'abc',
          createdAt: expect.any(Date),
        },
      });
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: 'member-1',
          action: 'device.access_refused',
          projectId,
          metadata: {
            deviceId,
            groupId,
            reason: 'NOT_APPROVED_FOR_GROUP',
            operation: 'DECRYPT',
          },
        },
      });
      expect(JSON.stringify(mocks.auditEvent.create.mock.calls)).not.toContain(
        itemHash,
      );
      expect(alerts.map(({ recipientUserId }) => recipientUserId)).toEqual([
        'admin-1',
        'acting-1',
      ]);
      expect(mocks.accessRefusalNotice.create).toHaveBeenCalledWith({
        data: {
          recipientUserId: 'admin-1',
          reason: 'NOT_APPROVED_FOR_GROUP',
          deviceId,
          groupId,
          projectId,
          attemptCount: 1,
          lastAttemptAt: expect.any(Date),
          createdAt: expect.any(Date),
        },
      });
    });

    it('adds a repeat attempt to the open alert instead of opening another', async () => {
      mocks.group.findMany.mockResolvedValue([adminsOf(groupId, 'admin-1')]);
      mocks.accessRefusalNotice.findFirst.mockResolvedValue({ id: 'notice-1' });

      await recordGroupRefusal(tx, refusal);

      expect(mocks.accessRefusalNotice.findFirst).toHaveBeenCalledWith({
        where: {
          recipientUserId: 'admin-1',
          deviceId,
          groupId,
          dismissedAt: null,
        },
        select: { id: true },
      });
      expect(mocks.accessRefusalNotice.create).not.toHaveBeenCalled();
      expect(mocks.accessRefusalNotice.update).toHaveBeenCalledWith({
        where: { id: 'notice-1' },
        data: {
          reason: 'NOT_APPROVED_FOR_GROUP',
          attemptCount: { increment: 1 },
          lastAttemptAt: expect.any(Date),
        },
      });
    });
  });

  describe('recordRemovedDeviceRefusal', () => {
    const device = {
      id: deviceId,
      userId: 'owner-1',
      lostAt: null as Date | null,
      deletedAt: null as Date | null,
    };

    it("alerts the owner and the admins of a revoked device's groups, one row per group", async () => {
      mocks.groupDevice.findMany.mockResolvedValue([
        { groupId, group: { projectId } },
      ]);
      // The owner admins nothing here; their own alert has no group.
      mocks.group.findMany.mockResolvedValue([
        adminsOf(groupId, 'admin-1', ['owner-1']),
      ]);

      const alerts = await recordRemovedDeviceRefusal(tx, device, 'abc');

      expect(mocks.accessRefusal.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            reason: 'DEVICE_REMOVED',
            userId: 'owner-1',
            groupId,
            projectId,
          }),
        ],
      });
      expect(
        alerts.map(({ recipientUserId, groupId: group }) => [
          recipientUserId,
          group,
        ]),
      ).toEqual([
        ['owner-1', null],
        ['admin-1', groupId],
      ]);
      expect(mocks.deviceFormerGroup.findMany).not.toHaveBeenCalled();
    });

    it('uses the saved groups of a deleted device, and calls a lost one lost', async () => {
      mocks.deviceFormerGroup.findMany.mockResolvedValue([
        { groupId, projectId, keyVersion: 2 },
      ]);
      mocks.group.findMany.mockResolvedValue([adminsOf(groupId, 'admin-1')]);

      const alerts = await recordRemovedDeviceRefusal(
        tx,
        { ...device, lostAt: new Date(), deletedAt: new Date() },
        'abc',
      );

      expect(mocks.groupDevice.findMany).not.toHaveBeenCalled();
      expect(alerts.every(({ reason }) => reason === 'DEVICE_LOST')).toBe(true);
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: 'owner-1',
          action: 'device.access_refused',
          projectId: null,
          metadata: { deviceId, groupIds: [groupId], reason: 'DEVICE_LOST' },
        },
      });
    });

    it('records one row without a group for a device that was in none', async () => {
      await recordRemovedDeviceRefusal(tx, device, 'abc');

      expect(mocks.accessRefusal.createMany).toHaveBeenCalledWith({
        data: [expect.not.objectContaining({ groupId: expect.anything() })],
      });
    });
  });

  describe('noteRemovedDeviceAttempt', () => {
    const peer = {
      deviceId,
      serial: 'abc',
      publicKeySha256: 'key',
    } as DevicePeer;
    const certificate = (status: string) => ({
      deviceId,
      publicKeySha256: 'key',
      device: { status },
    });

    it('ignores an active device, whatever refused it', async () => {
      mocks.deviceCertificate.findUnique.mockResolvedValue(
        certificate('ACTIVE'),
      );

      await noteRemovedDeviceAttempt(peer);

      expect(rateLimit.countInWindow).not.toHaveBeenCalled();
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('ignores a certificate that is not the one on record', async () => {
      mocks.deviceCertificate.findUnique.mockResolvedValue({
        ...certificate('REVOKED'),
        publicKeySha256: 'other',
      });

      await noteRemovedDeviceAttempt(peer);

      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('records a removed device at most once a minute, under its lock', async () => {
      mocks.deviceCertificate.findUnique.mockResolvedValue(
        certificate('REVOKED'),
      );
      mocks.device.findUnique.mockResolvedValue({
        id: deviceId,
        userId: 'owner-1',
        status: 'REVOKED',
        lostAt: null,
        deletedAt: new Date(),
      });
      rateLimit.countInWindow.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

      await noteRemovedDeviceAttempt(peer);
      await noteRemovedDeviceAttempt(peer);

      expect(rateLimit.countInWindow).toHaveBeenCalledWith(
        `refusal:device-removed:${deviceId}`,
        60,
      );
      expect(mocks.$transaction).toHaveBeenCalledTimes(1);
      expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mocks.accessRefusal.createMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendAccessAlerts', () => {
    const alert: AccessAlert = {
      recipientUserId: 'admin-1',
      reason: 'NOT_APPROVED_FOR_GROUP',
      deviceId,
      groupId,
      attempt: true,
      operation: 'DECRYPT',
      at: new Date('2026-12-04T10:00:00Z'),
    };

    beforeEach(() => {
      mocks.device.findMany.mockResolvedValue([
        {
          id: deviceId,
          name: '<b>Laptop</b>',
          os: 'WINDOWS',
          userId: 'member-1',
        },
      ]);
      mocks.group.findMany.mockResolvedValue([
        { id: groupId, name: 'Finance', project: { name: 'Payments' } },
      ]);
      auth.user.findMany.mockResolvedValue([
        { id: 'admin-1', name: 'Ada', email: 'ada@x.test' },
        { id: 'member-1', name: 'Grace', email: 'grace@x.test' },
      ]);
    });

    it('emails each recipient once an hour per device and group, with what typed names escaped', async () => {
      rateLimit.countInWindow.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

      sendAccessAlerts([alert]);
      await settle();
      sendAccessAlerts([alert]);
      await settle();

      expect(rateLimit.countInWindow).toHaveBeenCalledWith(
        `alert:access-refused:admin-1:${deviceId}:${groupId}`,
        3600,
      );
      expect(mail.send).toHaveBeenCalledTimes(1);
      const [email, userId] = mail.send.mock.calls[0] as [
        { to: string; html: string; text: string },
        string,
      ];
      expect(userId).toBe('admin-1');
      expect(email.to).toBe('ada@x.test');
      expect(email.html).toContain('&lt;b&gt;Laptop&lt;/b&gt;');
      expect(email.html).not.toContain('<b>Laptop</b>');
      expect(email.text).toContain('Grace');
      expect(email.text).toContain('"Finance"');
    });

    it('sends no email while Redis is down, without throwing', async () => {
      rateLimit.countInWindow.mockRejectedValue(new Error('down'));

      sendAccessAlerts([alert]);
      await settle();

      expect(mail.send).not.toHaveBeenCalled();
    });

    it('does nothing for no alerts', async () => {
      sendAccessAlerts([]);
      await settle();

      expect(rateLimit.countInWindow).not.toHaveBeenCalled();
    });
  });
});
