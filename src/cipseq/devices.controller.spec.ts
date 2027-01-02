import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { Prisma } from '../generated/cipseq/client.js';
import { DevicesController } from './devices.controller.js';
import type { DeleteDeviceDto } from './devices.dto.js';

const mocks = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  deviceCertificate: { updateMany: vi.fn() },
  device: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  groupMember: { findFirst: vi.fn(), findMany: vi.fn() },
  groupDevice: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  deviceEnvelope: {
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    groupBy: vi.fn(),
  },
  deviceCertificateAttempt: { deleteMany: vi.fn() },
  deviceCertificateNotice: { deleteMany: vi.fn() },
  deviceFormerGroup: { createMany: vi.fn() },
  group: { findMany: vi.fn() },
  accessRefusalNotice: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  auditEvent: { create: vi.fn() },
}));

const sessions = vi.hoisted(() => ({ signOutOtherSessions: vi.fn() }));
vi.mock('../auth/sessions.js', () => sessions);

// Emails go out after the commit; here only what was handed over is checked.
const alerts = vi.hoisted(() => ({ sendAccessAlerts: vi.fn() }));
vi.mock('./access-refusals.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendAccessAlerts: alerts.sendAccessAlerts,
}));

const plan = vi.hoisted(() => ({ assertDeviceAllowed: vi.fn() }));
vi.mock('./plan-limits.js', () => plan);

// Array transactions run their operations; interactive ones get the mocked
// models as their client.
const runTransaction = (operations: unknown) =>
  typeof operations === 'function'
    ? (operations as (tx: unknown) => Promise<unknown>)(mocks)
    : Promise.all(operations as unknown[]);
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: mocks,
}));

const user = { id: 'user-1' } as AuthUser;
const deviceId = 'dvc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const groupId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const date = new Date('2026-11-06T06:36:46.000Z');
const publicKey = Buffer.alloc(1568, 7).toString('base64');

const deviceRow = (status = 'ACTIVE') => ({
  id: deviceId,
  name: 'Work laptop',
  os: null as string | null,
  status,
  createdAt: date,
});
const stored = (overrides = {}) => ({
  ...deviceRow(),
  userId: user.id,
  publicKey,
  ...overrides,
});

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: 'test',
  });

describe('DevicesController', () => {
  const controller = new DevicesController();

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.$transaction.mockImplementation(runTransaction);
    mocks.device.findUnique.mockResolvedValue(null);
    mocks.groupMember.findMany.mockResolvedValue([]);
    mocks.device.create.mockResolvedValue(deviceRow());
    mocks.device.findFirst.mockResolvedValue(deviceRow());
    mocks.groupDevice.findMany.mockResolvedValue([]);
    mocks.deviceEnvelope.groupBy.mockResolvedValue([]);
    mocks.group.findMany.mockResolvedValue([]);
    mocks.accessRefusalNotice.findFirst.mockResolvedValue(null);
  });

  describe('register', () => {
    const register = (key = publicKey) =>
      controller.register(user, {
        deviceId,
        publicKey: key,
        name: 'Work laptop',
      });

    it('refuses a new device past the free-plan limit', async () => {
      plan.assertDeviceAllowed.mockRejectedValue(new ForbiddenException());

      await expect(register()).rejects.toBeInstanceOf(ForbiddenException);
      expect(plan.assertDeviceAllowed).toHaveBeenCalledWith(user, deviceId);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('checks the limit again inside the transaction', async () => {
      await register();

      expect(plan.assertDeviceAllowed).toHaveBeenLastCalledWith(
        user,
        deviceId,
        mocks,
      );
    });

    it('lets a retry of a registered device through without a limit check', async () => {
      mocks.device.findUnique.mockResolvedValue(stored());

      await expect(register()).resolves.toEqual(deviceRow());
      expect(plan.assertDeviceAllowed).not.toHaveBeenCalled();
    });

    it('just registers a device for someone in no groups', async () => {
      await expect(register()).resolves.toEqual(deviceRow());

      expect(mocks.device.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            id: deviceId,
            userId: user.id,
            name: 'Work laptop',
            publicKey,
            groups: { create: [] },
          },
        }),
      );
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: user.id,
          action: 'device.registered',
          projectId: null,
          metadata: { deviceId },
        },
      });
    });

    it('stores the operating system when the device sends it', async () => {
      mocks.device.create.mockResolvedValue({ ...deviceRow(), os: 'MACOS' });

      await expect(
        controller.register(user, { deviceId, publicKey, os: 'MACOS' }),
      ).resolves.toMatchObject({ os: 'MACOS' });
      expect(mocks.device.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ os: 'MACOS' }),
          select: expect.objectContaining({ os: true }),
        }),
      );
    });

    it('asks for approval in every live group the user is in', async () => {
      mocks.groupMember.findMany.mockResolvedValue([
        { groupId: 'group-1' },
        { groupId: 'group-2' },
      ]);

      await register();

      expect(mocks.groupMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: user.id,
            group: { archivedAt: null, project: { archivedAt: null } },
          },
        }),
      );
      expect(mocks.device.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            groups: {
              create: [
                { groupId: 'group-1', status: 'PENDING_APPROVAL' },
                { groupId: 'group-2', status: 'PENDING_APPROVAL' },
              ],
            },
          }) as object,
        }),
      );
    });

    it('accepts base64url', async () => {
      await expect(
        register(Buffer.alloc(1568, 251).toString('base64url')),
      ).resolves.toEqual(deviceRow());
    });

    it('refuses a key that is not 1568 bytes', async () => {
      await expect(
        register(Buffer.alloc(1184).toString('base64')),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.device.create).not.toHaveBeenCalled();
    });

    it('changes nothing when the same user registers the same key again', async () => {
      mocks.device.findUnique.mockResolvedValue(stored());

      await expect(register()).resolves.toEqual(deviceRow());
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['another account', { userId: 'someone-else' }],
      ['a different key', { publicKey: 'other' }],
      ['a revoked device', { status: 'REVOKED' }],
    ])('answers 409 for %s', async (_name, overrides) => {
      mocks.device.findUnique.mockResolvedValue(stored(overrides));

      await expect(register()).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('treats a race with the same registration as already registered', async () => {
      mocks.device.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(stored());
      mocks.$transaction.mockRejectedValue(prismaError('P2002'));

      await expect(register()).resolves.toEqual(deviceRow());
    });
  });

  describe('requestApproval', () => {
    const request = () => controller.requestApproval(user, deviceId, groupId);

    beforeEach(() => {
      mocks.groupMember.findFirst.mockResolvedValue({
        group: { projectId },
      });
      mocks.groupDevice.findFirst.mockResolvedValue(null);
    });

    it('opens a request for that one group only', async () => {
      await expect(request()).resolves.toEqual(deviceRow());

      expect(mocks.groupDevice.create).toHaveBeenCalledTimes(1);
      expect(mocks.groupDevice.create).toHaveBeenCalledWith({
        data: { groupId, deviceId, status: 'PENDING_APPROVAL' },
      });
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: user.id,
          action: 'device.approval_requested',
          projectId,
          metadata: { deviceId, groupId },
        },
      });
    });

    it("answers 404 for someone else's device", async () => {
      mocks.device.findFirst.mockResolvedValue(null);

      await expect(request()).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.device.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: deviceId, userId: user.id, deletedAt: null },
        }),
      );
    });

    it('answers 404 for a group they are not in', async () => {
      mocks.groupMember.findFirst.mockResolvedValue(null);

      await expect(request()).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.groupDevice.create).not.toHaveBeenCalled();
    });

    it('answers 409 for a device revoked everywhere', async () => {
      mocks.device.findFirst.mockResolvedValue(deviceRow('REVOKED'));

      await expect(request()).rejects.toBeInstanceOf(ConflictException);
    });

    it('answers 409 when a request is already open', async () => {
      mocks.groupDevice.findFirst.mockResolvedValue({ id: 'row' });

      await expect(request()).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.groupDevice.create).not.toHaveBeenCalled();
    });

    it('answers 409 when it loses a race for the open row', async () => {
      mocks.$transaction.mockRejectedValue(prismaError('P2002'));

      await expect(request()).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('revoke', () => {
    it('permanently revokes the device everywhere, in one transaction', async () => {
      await controller.revoke(user, deviceId);

      expect(mocks.$transaction).toHaveBeenCalledTimes(1);
      expect(mocks.device.update).toHaveBeenCalledWith({
        where: { id: deviceId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: expect.any(Date) },
      });
      // The device lock, then the rotation recommendation for its groups.
      expect(mocks.$executeRaw).toHaveBeenCalledTimes(2);
      expect(mocks.$executeRaw.mock.calls[1]).toContain('DEVICE_REVOKED');
      expect(mocks.deviceCertificate.updateMany).toHaveBeenCalledWith({
        where: { deviceId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(mocks.groupDevice.updateMany).toHaveBeenCalledWith({
        where: {
          deviceId,
          status: { in: ['PENDING_APPROVAL', 'APPROVED'] },
        },
        data: {
          status: 'REVOKED',
          revokedByUserId: user.id,
          revokedAt: expect.any(Date),
        },
      });
      expect(mocks.deviceEnvelope.updateMany).toHaveBeenCalledWith({
        where: { deviceId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it("answers 404 for someone else's device", async () => {
      mocks.device.findFirst.mockResolvedValue(null);

      await expect(controller.revoke(user, deviceId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('answers 409 when it was already revoked', async () => {
      mocks.device.findFirst.mockResolvedValue(deviceRow('REVOKED'));

      await expect(controller.revoke(user, deviceId)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });
  });

  describe('delete', () => {
    const session = { token: 'current-token' };
    const request = { session } as unknown as FastifyRequest;
    const remove = (body: DeleteDeviceDto = {}) =>
      controller.delete(user, request, deviceId, body);

    const expectDeleted = (lost = false) => {
      for (const model of [
        mocks.deviceEnvelope,
        mocks.groupDevice,
        mocks.deviceCertificateAttempt,
        mocks.deviceCertificateNotice,
      ]) {
        expect(model.deleteMany).toHaveBeenCalledWith({ where: { deviceId } });
      }
      expect(mocks.device.update).toHaveBeenCalledWith({
        where: { id: deviceId, deletedAt: null },
        data: lost
          ? { deletedAt: expect.any(Date), lostAt: expect.any(Date) }
          : { deletedAt: expect.any(Date) },
      });
      // Certificates stay, revoked, for the operation records.
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: user.id,
          action: 'device.deleted',
          projectId: null,
          metadata: { deviceId, lost },
        },
      });
    };

    it('revokes an active device everywhere, then deletes it, in one transaction', async () => {
      mocks.device.findFirst.mockResolvedValue(deviceRow());

      await remove();

      expect(mocks.$transaction).toHaveBeenCalledTimes(1);
      expect(mocks.device.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: deviceId, userId: user.id, deletedAt: null },
        }),
      );
      expect(mocks.device.update).toHaveBeenCalledWith({
        where: { id: deviceId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: expect.any(Date) },
      });
      expect(mocks.deviceCertificate.updateMany).toHaveBeenCalledWith({
        where: { deviceId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expectDeleted();
      expect(sessions.signOutOtherSessions).not.toHaveBeenCalled();
      expect(alerts.sendAccessAlerts).toHaveBeenCalledWith([]);
    });

    it('deletes a device that was already revoked, under the device lock', async () => {
      mocks.device.findFirst.mockResolvedValue(deviceRow('REVOKED'));

      await remove();

      expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mocks.deviceCertificate.updateMany).not.toHaveBeenCalled();
      expectDeleted();
    });

    it('saves the groups it was approved for, with the key version it had, before its approvals go', async () => {
      mocks.groupDevice.findMany.mockResolvedValue([
        { groupId, group: { projectId } },
        { groupId: 'never-keyed', group: { projectId } },
      ]);
      mocks.deviceEnvelope.groupBy.mockResolvedValue([
        { groupId, _max: { envelopeVersion: 3 } },
      ]);

      await remove();

      expect(mocks.groupDevice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId,
            OR: [
              { status: 'APPROVED' },
              { status: 'REVOKED', reviewedAt: { not: null } },
            ],
            group: { deletedAt: null },
          },
        }),
      );
      expect(mocks.deviceFormerGroup.createMany).toHaveBeenCalledWith({
        data: [
          { deviceId, groupId, projectId, keyVersion: 3 },
          { deviceId, groupId: 'never-keyed', projectId, keyVersion: null },
        ],
        skipDuplicates: true,
      });
      const saved =
        mocks.deviceFormerGroup.createMany.mock.invocationCallOrder[0];
      const removed = mocks.groupDevice.deleteMany.mock.invocationCallOrder[0];
      expect(saved).toBeLessThan(removed);
      // Not lost: nobody is alerted until it's used.
      expect(mocks.accessRefusalNotice.create).not.toHaveBeenCalled();
    });

    it("alerts the former groups' admins at once when it was lost, but not the owner", async () => {
      mocks.groupDevice.findMany.mockResolvedValue([
        { groupId, group: { projectId } },
      ]);
      mocks.group.findMany.mockResolvedValue([
        {
          id: groupId,
          project: { adminUserId: 'admin-1' },
          members: [{ userId: 'acting-1' }, { userId: user.id }],
        },
      ]);

      await remove({ lost: true });

      expectDeleted(true);
      for (const recipientUserId of ['admin-1', 'acting-1']) {
        expect(mocks.accessRefusalNotice.create).toHaveBeenCalledWith({
          data: {
            recipientUserId,
            reason: 'DEVICE_LOST',
            deviceId,
            groupId,
            projectId,
            attemptCount: 0,
            lastAttemptAt: null,
            createdAt: expect.any(Date),
          },
        });
      }
      expect(mocks.accessRefusalNotice.create).toHaveBeenCalledTimes(2);
      expect(alerts.sendAccessAlerts).toHaveBeenCalledWith([
        expect.objectContaining({
          recipientUserId: 'admin-1',
          attempt: false,
          reason: 'DEVICE_LOST',
        }),
        expect.objectContaining({ recipientUserId: 'acting-1' }),
      ]);
    });

    it('signs out every other session first, and audits it', async () => {
      sessions.signOutOtherSessions.mockResolvedValue(2);

      await remove({ signOutEverywhere: true });

      expect(sessions.signOutOtherSessions).toHaveBeenCalledWith(
        user.id,
        'current-token',
      );
      expect(
        sessions.signOutOtherSessions.mock.invocationCallOrder[0],
      ).toBeLessThan(mocks.$transaction.mock.invocationCallOrder[0]);
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: user.id,
          action: 'auth.sessions_revoked',
          projectId: null,
          metadata: { count: 2, reason: 'device_deleted', deviceId },
        },
      });
      expectDeleted();
    });

    it('deletes nothing when the other sessions could not be signed out', async () => {
      sessions.signOutOtherSessions.mockRejectedValue(new Error('down'));

      await expect(remove({ signOutEverywhere: true })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it("answers 404 for someone else's device, or one already deleted", async () => {
      mocks.device.findFirst.mockResolvedValue(null);

      await expect(remove({ signOutEverywhere: true })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.$transaction).not.toHaveBeenCalled();
      expect(sessions.signOutOtherSessions).not.toHaveBeenCalled();
    });

    it('answers 409 when a concurrent request deleted it first', async () => {
      mocks.device.findFirst.mockResolvedValue(deviceRow('REVOKED'));
      mocks.$transaction.mockRejectedValue(prismaError('P2025'));

      await expect(remove()).rejects.toBeInstanceOf(ConflictException);
      expect(alerts.sendAccessAlerts).not.toHaveBeenCalled();
    });
  });
});
