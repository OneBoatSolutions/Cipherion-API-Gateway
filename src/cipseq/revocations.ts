import { BadRequestException } from '@nestjs/common';
import { Prisma } from '../generated/cipseq/client.js';
import type { RotationReason } from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { type CipSeqTransaction, lockDevice } from './device-lock.js';
import { OPEN_DEVICE_STATUSES } from './devices.dto.js';

// Revoking never rotates keys and needs no passphrase. Each function returns the
// writes for the caller's transaction, so they commit with its audit event. Every
// version of an envelope is soft deleted. A saved copy can't be recalled, which
// is why a rotation is still what cuts off a device that kept one: each device
// that had an envelope for the group raises a KeyRotationRecommendation for the
// project admin, in the same transaction (GET /workspace shows it until the key
// is rotated past that version, or it's dismissed).

// The global client for a batch $transaction([...]), or an interactive
// transaction's own client.
export type CipSeqClient = typeof cipseqPrisma | CipSeqTransaction;

type DeviceScope = { deviceId: string } | { device: { userId: string } };
type GroupScope =
  | { groupId: string }
  | { group: { projectId: string } }
  | Record<string, never>;

// Runs first, before the approvals and envelopes change: it reads the devices
// still approved (or waiting) in each group, and the newest envelope version
// each one had, soft-deleted ones included. A device that never had an
// envelope never had the key, so it raises nothing. Raising it again resets a
// dismissal.
export function recommendRotationWrite(
  actorUserId: string,
  reason: RotationReason,
  devices: DeviceScope,
  groups: GroupScope,
  client: CipSeqClient = cipseqPrisma,
  now = new Date(),
) {
  const device =
    'deviceId' in devices
      ? Prisma.sql`gd."deviceId" = ${devices.deviceId}`
      : Prisma.sql`d."userId" = ${devices.device.userId}`;
  const group =
    'groupId' in groups
      ? Prisma.sql`AND gd."groupId" = ${groups.groupId}::uuid`
      : 'group' in groups
        ? Prisma.sql`AND g."projectId" = ${groups.group.projectId}::uuid`
        : Prisma.empty;
  return client.$executeRaw`
    INSERT INTO "keyRotationRecommendation"
      ("groupId", "deviceId", "projectId", "reason", "keyVersion", "revokedByUserId", "createdAt")
    SELECT gd."groupId", gd."deviceId", g."projectId", ${reason}::"RotationReason",
      MAX(e."envelopeVersion"), ${actorUserId}, ${now}
    FROM "groupDevice" gd
    JOIN "group" g ON g."id" = gd."groupId"
    JOIN "device" d ON d."id" = gd."deviceId"
    JOIN "deviceEnvelope" e ON e."deviceId" = gd."deviceId" AND e."groupId" = gd."groupId"
    WHERE ${device} ${group}
      AND gd."status" IN ('PENDING_APPROVAL', 'APPROVED')
      AND g."deletedAt" IS NULL
    GROUP BY gd."groupId", gd."deviceId", g."projectId"
    ON CONFLICT ("groupId", "deviceId") DO UPDATE
    SET "reason" = EXCLUDED."reason",
      "keyVersion" = GREATEST("keyRotationRecommendation"."keyVersion", EXCLUDED."keyVersion"),
      "revokedByUserId" = EXCLUDED."revokedByUserId",
      "createdAt" = EXCLUDED."createdAt",
      "dismissedAt" = NULL`;
}

function closeDeviceAccess(
  actorUserId: string,
  reason: RotationReason,
  devices: DeviceScope,
  groups: GroupScope,
  client: CipSeqClient = cipseqPrisma,
) {
  const now = new Date();
  return [
    recommendRotationWrite(actorUserId, reason, devices, groups, client, now),
    client.groupDevice.updateMany({
      where: {
        ...devices,
        ...groups,
        status: { in: [...OPEN_DEVICE_STATUSES] },
      },
      data: {
        status: 'REVOKED',
        revokedByUserId: actorUserId,
        revokedAt: now,
      },
    }),
    client.deviceEnvelope.updateMany({
      where: { ...devices, ...groups, deletedAt: null },
      data: { deletedAt: now },
    }),
  ];
}

export function memberFromGroupWrites(
  actorUserId: string,
  groupId: string,
  targetUserId: string,
) {
  return [
    cipseqPrisma.groupMember.delete({
      where: { groupId_userId: { groupId, userId: targetUserId } },
    }),
    ...closeDeviceAccess(
      actorUserId,
      actorUserId === targetUserId ? 'MEMBER_LEFT' : 'MEMBER_REMOVED',
      { device: { userId: targetUserId } },
      { groupId },
    ),
  ];
}

// A project has no direct members, so this removes them from each of its groups.
export function memberFromProjectWrites(
  actorUserId: string,
  projectId: string,
  targetUserId: string,
) {
  return [
    cipseqPrisma.groupMember.deleteMany({
      where: { userId: targetUserId, group: { projectId } },
    }),
    ...closeDeviceAccess(
      actorUserId,
      'MEMBER_REMOVED',
      { device: { userId: targetUserId } },
      { group: { projectId } },
    ),
  ];
}

export function deviceFromGroupWrites(
  actorUserId: string,
  groupId: string,
  deviceId: string,
) {
  return closeDeviceAccess(
    actorUserId,
    'DEVICE_REVOKED',
    { deviceId },
    { groupId },
  );
}

export function deviceFromProjectWrites(
  actorUserId: string,
  projectId: string,
  deviceId: string,
) {
  return closeDeviceAccess(
    actorUserId,
    'DEVICE_REVOKED',
    { deviceId },
    { group: { projectId } },
  );
}

// Permanent: the device's id can't be registered again. Its certificates go with
// it, under the lock, so one being issued right now can't survive this. The other
// revocations leave certificates alone: a device removed from one group or project
// is still the same device everywhere else.
export function deviceEverywhereWrites(
  actorUserId: string,
  deviceId: string,
  client: CipSeqClient = cipseqPrisma,
  reason: RotationReason = 'DEVICE_REVOKED',
) {
  const now = new Date();
  return [
    lockDevice(client, deviceId),
    client.device.update({
      where: { id: deviceId, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: now },
    }),
    client.deviceCertificate.updateMany({
      where: { deviceId, revokedAt: null },
      data: { revokedAt: now },
    }),
    ...closeDeviceAccess(actorUserId, reason, { deviceId }, {}, client),
  ];
}

interface RevocationTarget {
  actorUserId: string;
  adminUserId: string;
  targetUserId: string;
}

// Nobody can target the project admin, and an acting admin can't target themselves.
// A group has one acting admin, so everyone else in it is a plain member there,
// whatever role they have in another group.
export function assertMayRevokeMember({
  actorUserId,
  adminUserId,
  targetUserId,
}: RevocationTarget): void {
  if (targetUserId === adminUserId) {
    throw new BadRequestException("The project admin can't be revoked");
  }
  if (targetUserId === actorUserId) {
    throw new BadRequestException("You can't target yourself");
  }
}

// The same rules, for the person a device belongs to. The project admin can revoke
// any device in their project, including their own.
export function assertMayRevokeDeviceOf({
  actorUserId,
  adminUserId,
  targetUserId,
}: RevocationTarget): void {
  if (actorUserId === adminUserId) {
    return;
  }
  if (targetUserId === adminUserId) {
    throw new BadRequestException(
      "The project admin's device can't be revoked",
    );
  }
  if (targetUserId === actorUserId) {
    throw new BadRequestException("You can't target yourself");
  }
}
