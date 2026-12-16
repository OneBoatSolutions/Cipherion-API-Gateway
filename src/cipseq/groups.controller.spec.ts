import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { Prisma } from '../generated/cipseq/client.js';
import { IncorrectPassphraseException } from '../kms/incorrect-passphrase.exception.js';
import { GroupsController } from './groups.controller.js';

const mocks = vi.hoisted(() => ({
  kmsCall: vi.fn(),
  reservePassphraseAttempt: vi.fn(),
  releasePassphraseAttempt: vi.fn(),
  clearPassphraseAttempts: vi.fn(),
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  project: { findFirst: vi.fn() },
  projectKeys: { findUniqueOrThrow: vi.fn() },
  group: {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  groupKeys: { update: vi.fn(), deleteMany: vi.fn() },
  groupKeyVersion: {
    create: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
  },
  groupMember: {
    delete: vi.fn(),
    deleteMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  groupInvitation: { deleteMany: vi.fn() },
  device: { findMany: vi.fn() },
  groupDevice: { updateMany: vi.fn(), deleteMany: vi.fn() },
  deviceEnvelope: { updateMany: vi.fn(), deleteMany: vi.fn() },
  accessRefusalNotice: { deleteMany: vi.fn() },
  deviceFormerGroup: { deleteMany: vi.fn() },
  keyRotationRecommendation: { deleteMany: vi.fn() },
  envelopeJob: { findUnique: vi.fn(), deleteMany: vi.fn() },
  auditEvent: { create: vi.fn() },
  countMissingEnvelopes: vi.fn(),
  startEnvelopeJob: vi.fn(),
}));

vi.mock('../kms/kms-call.js', () => ({ kmsCall: mocks.kmsCall }));
vi.mock('./device-envelopes.js', () => ({
  countMissingEnvelopes: mocks.countMissingEnvelopes,
  startEnvelopeJob: mocks.startEnvelopeJob,
}));
vi.mock('./passphrase-attempts.js', () => ({
  reservePassphraseAttempt: mocks.reservePassphraseAttempt,
  releasePassphraseAttempt: mocks.releasePassphraseAttempt,
  clearPassphraseAttempts: mocks.clearPassphraseAttempts,
}));
const plan = vi.hoisted(() => ({
  assertGroupAllowed: vi.fn(),
  seatCheckAround: vi.fn(),
}));
vi.mock('./plan-limits.js', () => plan);

// Array transactions run their operations; interactive ones get the mocked
// models as their client.
const runTransaction = (operations: unknown) =>
  typeof operations === 'function'
    ? (operations as (tx: unknown) => Promise<unknown>)(mocks)
    : Promise.all(operations as unknown[]);
vi.mock('../lib/cipseq-prisma.js', () => ({
  // Everything but the hoisted helpers, so deletions.ts finds its models too.
  cipseqPrisma: mocks,
}));

const PASSPHRASE = 'correct horse battery staple';
const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const groupId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const date = new Date('2026-11-05T06:36:46.000Z');
const admin = { id: 'admin-1' } as AuthUser;
const member = { id: 'member-1' } as AuthUser;
const target = 'target-1';

const projectRow = (currentKeyVersion: number | null = 1) => ({
  id: projectId,
  name: 'Payments',
  description: 'Card and invoice data',
  adminUserId: admin.id,
  createdAt: date,
  updatedAt: date,
  archivedAt: null as Date | null,
  keys: { currentKeyVersion },
});

const groupRow = (
  currentGdekVersion = 1,
  members: { role: string }[] = [],
) => ({
  id: groupId,
  projectId,
  name: 'Finance',
  description: 'Invoices and payroll',
  createdAt: date,
  updatedAt: date,
  archivedAt: null as Date | null,
  keys: { currentGdekVersion },
  members,
});

const groupResponse = (gdekVersion: number) => ({
  id: groupId,
  projectId,
  name: 'Finance',
  description: 'Invoices and payroll',
  role: 'ADMIN',
  gdekVersion,
  createdAt: date,
  updatedAt: date,
  archivedAt: null,
});

const projectKeys = {
  projectId,
  wrappedProjectRootKeyIv: 'root-iv',
  wrappedProjectRootKey: 'root-key',
  wrappedProjectRootKeyTag: 'root-tag',
  wrappedProjectEncryptionKeyIv: 'enc-iv',
  wrappedProjectEncryptionKey: 'enc-key',
  wrappedProjectEncryptionKeyTag: 'enc-tag',
  userPassphraseSalt: 'salt',
  currentKeyVersion: 1,
};

const kmsRequest = {
  WrappedProjectRootKeyIV: 'root-iv',
  WrappedProjectRootKey: 'root-key',
  WrappedProjectRootKeyTag: 'root-tag',
  WrappedProjectEncryptionKeyIV: 'enc-iv',
  WrappedProjectEncryptionKey: 'enc-key',
  WrappedProjectEncryptionKeyTag: 'enc-tag',
  UserPassphrase: PASSPHRASE,
  UserPassphraseSalt: 'salt',
};

const kmsResponse = (GroupId: string) => ({
  GroupId,
  WrappedGroupRootKeyIV: 'grk-iv',
  WrappedGroupRootKey: 'grk',
  WrappedGroupRootKeyTag: 'grk-tag',
  WrappedGroupDataEncryptionKeyIV: 'gdek-iv',
  WrappedGroupDataEncryptionKey: 'gdek',
  WrappedGroupDataEncryptionKeyTag: 'gdek-tag',
});

const storedKeys = {
  wrappedGroupRootKeyIv: 'grk-iv',
  wrappedGroupRootKey: 'grk',
  wrappedGroupRootKeyTag: 'grk-tag',
  wrappedGroupDataEncryptionKeyIv: 'gdek-iv',
  wrappedGroupDataEncryptionKey: 'gdek',
  wrappedGroupDataEncryptionKeyTag: 'gdek-tag',
};

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: 'test',
  });

describe('GroupsController', () => {
  const controller = new GroupsController();

  // Every call the controller can make as someone other than the project admin.
  const writes: [string, (user: AuthUser) => Promise<unknown>][] = [
    [
      'create',
      (user) =>
        controller.create(user, projectId, {
          name: 'Finance',
          description: 'Invoices and payroll',
          passphrase: PASSPHRASE,
        }),
    ],
    ['update', (user) => controller.update(user, projectId, groupId, {})],
    ['archive', (user) => controller.archive(user, projectId, groupId)],
    ['unarchive', (user) => controller.unarchive(user, projectId, groupId)],
    [
      'delete',
      (user) =>
        controller.delete(user, projectId, groupId, { confirmName: 'Finance' }),
    ],
    [
      'rotate',
      (user) =>
        controller.rotate(user, projectId, groupId, { passphrase: PASSPHRASE }),
    ],
    [
      'updateMember',
      (user) =>
        controller.updateMember(user, projectId, groupId, target, {
          role: 'ACTING_ADMIN',
        }),
    ],
  ];

  beforeEach(() => {
    vi.resetAllMocks();
    plan.seatCheckAround.mockResolvedValue(async () => undefined);
    mocks.$transaction.mockImplementation(runTransaction);
    mocks.project.findFirst.mockResolvedValue(projectRow());
    mocks.group.findFirst.mockResolvedValue(groupRow());
    mocks.projectKeys.findUniqueOrThrow.mockResolvedValue(projectKeys);
    mocks.device.findMany.mockResolvedValue([]);
    mocks.countMissingEnvelopes.mockResolvedValue(3);
    mocks.kmsCall.mockImplementation((_method, request: { GroupId: string }) =>
      Promise.resolve(kmsResponse(request.GroupId)),
    );
  });

  describe('access', () => {
    it.each(writes)('%s gives a project member 403', async (_name, call) => {
      await expect(call(member)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.kmsCall).not.toHaveBeenCalled();
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it.each(writes)('%s gives a non-member 404', async (_name, call) => {
      mocks.project.findFirst.mockResolvedValue(null);

      await expect(call(member)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.kmsCall).not.toHaveBeenCalled();
    });

    it('answers 404 for a group that is deleted or in another project', async () => {
      mocks.group.findFirst.mockResolvedValue(null);

      await expect(
        controller.rotate(admin, projectId, groupId, {
          passphrase: PASSPHRASE,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.group.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: groupId, projectId, archivedAt: null },
        }),
      );
    });
  });

  describe('create', () => {
    const dto = {
      name: 'Finance',
      description: 'Invoices and payroll',
      passphrase: PASSPHRASE,
    };

    it('refuses past the free-plan limit before trying the passphrase', async () => {
      plan.assertGroupAllowed.mockRejectedValue(new ForbiddenException());

      await expect(
        controller.create(admin, projectId, dto),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(plan.assertGroupAllowed).toHaveBeenCalledWith(projectRow());
      expect(mocks.reservePassphraseAttempt).not.toHaveBeenCalled();
      expect(mocks.kmsCall).not.toHaveBeenCalled();
    });

    it('checks the limit again inside the transaction', async () => {
      mocks.group.create.mockResolvedValue(groupRow());

      await controller.create(admin, projectId, dto);

      expect(plan.assertGroupAllowed).toHaveBeenLastCalledWith(
        projectRow(),
        mocks,
      );
    });

    it('stores the wrapped pair as version 1 with the admin as a group admin', async () => {
      mocks.group.create.mockResolvedValue(groupRow());

      await expect(controller.create(admin, projectId, dto)).resolves.toEqual(
        groupResponse(1),
      );

      const { data } = mocks.group.create.mock.calls[0][0] as {
        data: { id: string };
      };
      expect(data).toEqual({
        id: expect.any(String),
        projectId,
        name: 'Finance',
        description: 'Invoices and payroll',
        keys: { create: { ...storedKeys, currentGdekVersion: 1 } },
        keyVersions: { create: { gdekVersion: 1 } },
        members: { create: { userId: admin.id, role: 'ADMIN' } },
        devices: { create: [] },
      });
      expect(mocks.kmsCall).toHaveBeenCalledWith(
        'createAndWrapNewGroupRootKeyAndGroupDataEncryptionKey',
        { ...kmsRequest, GroupId: data.id },
      );
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.created',
          projectId,
          metadata: { groupId: data.id, name: 'Finance' },
        },
      });
      expect(JSON.stringify(mocks.group.create.mock.calls)).not.toContain(
        PASSPHRASE,
      );
      expect(JSON.stringify(mocks.auditEvent.create.mock.calls)).not.toContain(
        PASSPHRASE,
      );
    });

    it("asks for approval of the creator's active devices", async () => {
      mocks.group.create.mockResolvedValue(groupRow());
      mocks.device.findMany.mockResolvedValue([{ id: 'dvc_own' }]);

      await controller.create(admin, projectId, dto);

      expect(mocks.device.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: admin.id, status: 'ACTIVE' },
        }),
      );
      expect(mocks.group.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            devices: {
              create: [{ deviceId: 'dvc_own', status: 'PENDING_APPROVAL' }],
            },
          }) as object,
        }),
      );
    });

    it('answers 409 and uses no attempt if the project is not initialised', async () => {
      mocks.project.findFirst.mockResolvedValue(projectRow(null));

      await expect(
        controller.create(admin, projectId, dto),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.reservePassphraseAttempt).not.toHaveBeenCalled();
      expect(mocks.kmsCall).not.toHaveBeenCalled();
    });

    it('refuses keys returned for a different group', async () => {
      mocks.kmsCall.mockResolvedValue(kmsResponse('another-group'));

      await expect(
        controller.create(admin, projectId, dto),
      ).rejects.toBeInstanceOf(BadGatewayException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
      expect(mocks.releasePassphraseAttempt).toHaveBeenCalledWith(projectId);
    });
  });

  describe('update', () => {
    it('updates only the fields sent and records them', async () => {
      mocks.group.update.mockResolvedValue({
        ...groupRow(),
        name: 'Accounts',
      });

      await expect(
        controller.update(admin, projectId, groupId, { name: 'Accounts' }),
      ).resolves.toEqual({ ...groupResponse(1), name: 'Accounts' });

      expect(mocks.group.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: groupId },
          data: { name: 'Accounts', description: undefined },
        }),
      );
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.updated',
          projectId,
          metadata: { groupId, name: 'Accounts', changed: ['name'] },
        },
      });
    });

    it('writes nothing when no field is sent', async () => {
      await expect(
        controller.update(admin, projectId, groupId, {}),
      ).resolves.toEqual(groupResponse(1));
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('archive', () => {
    it('archives the group and keeps its keys', async () => {
      await controller.archive(admin, projectId, groupId);

      expect(mocks.group.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: groupId, projectId, deletedAt: null },
        }),
      );
      expect(mocks.group.update).toHaveBeenCalledWith({
        where: { id: groupId },
        data: { archivedAt: expect.any(Date) },
      });
      expect(mocks.groupKeys.deleteMany).not.toHaveBeenCalled();
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.archived',
          projectId,
          metadata: { groupId, name: 'Finance' },
        },
      });
    });

    it('answers 409 when it is already archived', async () => {
      mocks.group.findFirst.mockResolvedValue({
        ...groupRow(),
        archivedAt: date,
      });

      await expect(
        controller.archive(admin, projectId, groupId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('unarchive', () => {
    beforeEach(() => {
      mocks.group.findFirst.mockResolvedValue({
        ...groupRow(),
        archivedAt: date,
      });
      mocks.group.updateMany.mockResolvedValue({ count: 1 });
    });

    it('un-archives it after checking the free plan twice', async () => {
      await controller.unarchive(admin, projectId, groupId);

      expect(plan.assertGroupAllowed).toHaveBeenNthCalledWith(1, projectRow());
      expect(plan.assertGroupAllowed).toHaveBeenNthCalledWith(
        2,
        projectRow(),
        mocks,
      );
      expect(mocks.group.updateMany).toHaveBeenCalledWith({
        where: {
          id: groupId,
          archivedAt: { not: null },
          deletedAt: null,
          project: { archivedAt: null },
        },
        data: { archivedAt: null },
      });
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.unarchived',
          projectId,
          metadata: { groupId, name: 'Finance' },
        },
      });
    });

    it('answers 409 while the project is archived', async () => {
      mocks.project.findFirst.mockResolvedValue({
        ...projectRow(),
        archivedAt: date,
      });

      await expect(
        controller.unarchive(admin, projectId, groupId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(plan.assertGroupAllowed).not.toHaveBeenCalled();
    });

    it('answers 409 when it is not archived', async () => {
      mocks.group.findFirst.mockResolvedValue(groupRow());

      await expect(
        controller.unarchive(admin, projectId, groupId),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses past the free-plan limit', async () => {
      plan.assertGroupAllowed.mockRejectedValue(new ForbiddenException());

      await expect(
        controller.unarchive(admin, projectId, groupId),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.group.updateMany).not.toHaveBeenCalled();
    });

    it('answers 409 when a concurrent request got there first', async () => {
      mocks.group.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        controller.unarchive(admin, projectId, groupId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.auditEvent.create).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    const confirm = { confirmName: 'Finance' };

    beforeEach(() => {
      mocks.envelopeJob.findUnique.mockResolvedValue(null);
    });

    it('destroys the keys and memberships, and keeps the row and its name', async () => {
      await controller.delete(admin, projectId, groupId, confirm);

      for (const model of [
        // The alerts about the group go; the refusals themselves stay.
        mocks.accessRefusalNotice,
        mocks.deviceFormerGroup,
        mocks.keyRotationRecommendation,
        mocks.deviceEnvelope,
        mocks.groupDevice,
        mocks.groupInvitation,
        mocks.groupMember,
        mocks.envelopeJob,
        mocks.groupKeyVersion,
        mocks.groupKeys,
      ]) {
        expect(model.deleteMany).toHaveBeenCalledWith({ where: { groupId } });
      }
      expect(mocks.group.update).toHaveBeenCalledWith({
        where: { id: groupId },
        data: { deletedAt: expect.any(Date), archivedAt: expect.any(Date) },
      });
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.deleted',
          projectId,
          metadata: { groupId, name: 'Finance', permanent: true },
        },
      });
    });

    it('deletes an archived group too', async () => {
      mocks.group.findFirst.mockResolvedValue({
        ...groupRow(),
        archivedAt: date,
      });

      await controller.delete(admin, projectId, groupId, confirm);

      expect(mocks.group.update).toHaveBeenCalledWith({
        where: { id: groupId },
        data: { deletedAt: expect.any(Date), archivedAt: date },
      });
    });

    it('answers 400 when confirmName is not the exact name', async () => {
      await expect(
        controller.delete(admin, projectId, groupId, {
          confirmName: 'Finance ',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('answers 409 while an envelope job is running', async () => {
      mocks.envelopeJob.findUnique.mockResolvedValue({
        status: 'RUNNING',
        lastActiveAt: new Date(),
      });

      await expect(
        controller.delete(admin, projectId, groupId, confirm),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('rotate', () => {
    const rotate = () =>
      controller.rotate(admin, projectId, groupId, { passphrase: PASSPHRASE });

    it('overwrites the pair, bumps the version and keeps no key material on the version row', async () => {
      await expect(rotate()).resolves.toEqual({
        ...groupResponse(2),
        envelopesToCreate: 3,
      });

      expect(mocks.kmsCall).toHaveBeenCalledWith(
        'createAndWrapNewGroupRootKeyAndGroupDataEncryptionKey',
        { ...kmsRequest, GroupId: groupId },
      );
      expect(mocks.groupKeyVersion.create).toHaveBeenCalledWith({
        data: { groupId, gdekVersion: 2 },
      });
      expect(mocks.groupKeys.update).toHaveBeenCalledWith({
        where: { groupId },
        data: { ...storedKeys, currentGdekVersion: 2 },
      });
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.key_rotated',
          projectId,
          metadata: { groupId, fromVersion: 1, toVersion: 2 },
        },
      });
      expect(mocks.clearPassphraseAttempts).toHaveBeenCalledWith(projectId);
    });

    it('starts the envelope job after the keys commit', async () => {
      await rotate();

      expect(mocks.startEnvelopeJob).toHaveBeenCalledWith(
        admin.id,
        projectId,
        [groupId],
        PASSPHRASE,
        'ROTATION',
      );
      expect(mocks.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.startEnvelopeJob.mock.invocationCallOrder[0],
      );
    });

    it('refuses a rotation within 48 hours and uses no attempt', async () => {
      const lastRotation = new Date(Date.now() - 47 * 60 * 60 * 1000);
      mocks.groupKeyVersion.findFirst.mockResolvedValue({
        createdAt: lastRotation,
      });

      await expect(rotate()).rejects.toBeInstanceOf(ConflictException);

      expect(mocks.groupKeyVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { groupId, gdekVersion: { gt: 1 } },
        }),
      );
      expect(mocks.reservePassphraseAttempt).not.toHaveBeenCalled();
      expect(mocks.kmsCall).not.toHaveBeenCalled();
      expect(mocks.startEnvelopeJob).not.toHaveBeenCalled();
    });

    it('allows a rotation after 48 hours', async () => {
      mocks.groupKeyVersion.findFirst.mockResolvedValue({
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000 - 1000),
      });

      await expect(rotate()).resolves.toMatchObject({ gdekVersion: 2 });
    });

    it('keeps a wrong passphrase counted and writes nothing', async () => {
      mocks.kmsCall.mockRejectedValue(new IncorrectPassphraseException());

      await expect(rotate()).rejects.toBeInstanceOf(
        IncorrectPassphraseException,
      );
      expect(mocks.reservePassphraseAttempt).toHaveBeenCalledWith(projectId);
      expect(mocks.releasePassphraseAttempt).not.toHaveBeenCalled();
      expect(mocks.clearPassphraseAttempts).not.toHaveBeenCalled();
      expect(mocks.$transaction).not.toHaveBeenCalled();
      expect(mocks.startEnvelopeJob).not.toHaveBeenCalled();
    });

    it('gives the attempt back when the KMS is down', async () => {
      mocks.kmsCall.mockRejectedValue(new ServiceUnavailableException());

      await expect(rotate()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(mocks.releasePassphraseAttempt).toHaveBeenCalledWith(projectId);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('answers 409 when a concurrent rotation got there first', async () => {
      mocks.$transaction.mockRejectedValue(prismaError('P2002'));

      await expect(rotate()).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.releasePassphraseAttempt).toHaveBeenCalledWith(projectId);
      expect(mocks.clearPassphraseAttempts).not.toHaveBeenCalled();
    });

    it('does not call the KMS over the attempt limit', async () => {
      mocks.reservePassphraseAttempt.mockRejectedValue(new Error('limit'));

      await expect(rotate()).rejects.toThrow('limit');
      expect(mocks.kmsCall).not.toHaveBeenCalled();
    });
  });

  describe('updateMember', () => {
    const update = (userId = target) =>
      controller.updateMember(admin, projectId, groupId, userId, {
        role: 'ACTING_ADMIN',
      });

    it('changes the role and records it', async () => {
      const row = { userId: target, role: 'ACTING_ADMIN', createdAt: date };
      mocks.groupMember.update.mockResolvedValue(row);

      await expect(update()).resolves.toEqual(row);

      expect(mocks.groupMember.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { groupId_userId: { groupId, userId: target } },
          data: { role: 'ACTING_ADMIN' },
        }),
      );
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.member_role_changed',
          projectId,
          metadata: { groupId, targetUserId: target, role: 'ACTING_ADMIN' },
        },
      });
    });

    it('answers 409 when the group already has an acting admin', async () => {
      mocks.$transaction.mockRejectedValue(prismaError('P2002'));

      await expect(update()).rejects.toBeInstanceOf(ConflictException);
    });

    it('protects the project admin', async () => {
      await expect(update(admin.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('answers 404 for someone who is not in the group', async () => {
      mocks.$transaction.mockRejectedValue(prismaError('P2025'));

      await expect(update()).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('leave', () => {
    const leave = (user: AuthUser = member) =>
      controller.leave(user, projectId, groupId);

    it.each(['MEMBER', 'ACTING_ADMIN'])(
      'lets a %s leave: membership and their envelopes go, keys stay',
      async (role) => {
        mocks.group.findFirst.mockResolvedValue(groupRow(1, [{ role }]));

        await leave();

        expect(mocks.groupMember.delete).toHaveBeenCalledWith({
          where: { groupId_userId: { groupId, userId: member.id } },
        });
        expect(mocks.deviceEnvelope.updateMany).toHaveBeenCalledWith({
          where: { device: { userId: member.id }, groupId, deletedAt: null },
          data: { deletedAt: expect.any(Date) },
        });
        expect(mocks.kmsCall).not.toHaveBeenCalled();
        // The project admin is asked to rotate the key.
        expect(mocks.$executeRaw.mock.calls[0]).toContain('MEMBER_LEFT');
        expect(mocks.auditEvent.create).toHaveBeenCalledWith({
          data: {
            userId: member.id,
            action: 'group.member_left',
            projectId,
            metadata: { groupId, name: 'Finance' },
          },
        });
      },
    );

    it('answers 400 to the project admin', async () => {
      await expect(leave(admin)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it("answers 404 to someone who isn't in the group", async () => {
      mocks.group.findFirst.mockResolvedValue(groupRow(1, []));

      await expect(leave()).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.$transaction).not.toHaveBeenCalled();
    });

    it('answers 404 when they were removed meanwhile', async () => {
      mocks.group.findFirst.mockResolvedValue(
        groupRow(1, [{ role: 'MEMBER' }]),
      );
      mocks.$transaction.mockRejectedValue(prismaError('P2025'));

      await expect(leave()).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('revoke', () => {
    const revoke = (user: AuthUser = admin, userId = target) =>
      controller.revoke(user, projectId, groupId, userId);
    const acting = { id: 'acting-1' } as AuthUser;

    const expectNothingChanged = () => {
      expect(mocks.$transaction).not.toHaveBeenCalled();
      expect(mocks.groupMember.delete).not.toHaveBeenCalled();
    };

    it('removes the member and soft deletes their envelopes without rotating', async () => {
      await expect(revoke()).resolves.toEqual(groupResponse(1));

      expect(mocks.$transaction).toHaveBeenCalledTimes(1);
      expect(mocks.groupMember.delete).toHaveBeenCalledWith({
        where: { groupId_userId: { groupId, userId: target } },
      });
      expect(mocks.groupDevice.updateMany).toHaveBeenCalledWith({
        where: {
          device: { userId: target },
          groupId,
          status: { in: ['PENDING_APPROVAL', 'APPROVED'] },
        },
        data: {
          status: 'REVOKED',
          revokedByUserId: admin.id,
          revokedAt: expect.any(Date),
        },
      });
      expect(mocks.deviceEnvelope.updateMany).toHaveBeenCalledWith({
        where: { device: { userId: target }, groupId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mocks.$executeRaw.mock.calls[0]).toContain('MEMBER_REMOVED');
      expect(mocks.auditEvent.create).toHaveBeenCalledWith({
        data: {
          userId: admin.id,
          action: 'group.member_revoked',
          projectId,
          metadata: { groupId, targetUserId: target },
        },
      });
      expect(mocks.kmsCall).not.toHaveBeenCalled();
      expect(mocks.groupKeys.update).not.toHaveBeenCalled();
      expect(mocks.groupKeyVersion.create).not.toHaveBeenCalled();
      expect(mocks.reservePassphraseAttempt).not.toHaveBeenCalled();
    });

    it("lets the group's acting admin revoke without approval", async () => {
      mocks.group.findFirst.mockResolvedValue(
        groupRow(1, [{ role: 'ACTING_ADMIN' }]),
      );

      await expect(revoke(acting)).resolves.toEqual({
        ...groupResponse(1),
        role: 'ACTING_ADMIN',
      });
      expect(mocks.groupMember.delete).toHaveBeenCalled();
    });

    it('refuses an acting admin targeting themselves', async () => {
      mocks.group.findFirst.mockResolvedValue(
        groupRow(1, [{ role: 'ACTING_ADMIN' }]),
      );

      await expect(revoke(acting, acting.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expectNothingChanged();
    });

    it('protects the project admin', async () => {
      await expect(revoke(admin, admin.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expectNothingChanged();
    });

    it('gives a plain member 403 and someone outside the group 404', async () => {
      mocks.group.findFirst.mockResolvedValue(
        groupRow(1, [{ role: 'MEMBER' }]),
      );
      await expect(revoke(member)).rejects.toBeInstanceOf(ForbiddenException);

      mocks.group.findFirst.mockResolvedValue(groupRow());
      await expect(revoke(member)).rejects.toBeInstanceOf(NotFoundException);
      expectNothingChanged();
    });

    it('answers 404 when the member is not in the group', async () => {
      mocks.$transaction.mockRejectedValue(prismaError('P2025'));

      await expect(revoke()).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
