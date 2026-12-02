import { cipseqPrisma } from '../lib/cipseq-prisma.js';

// A permanent delete removes the wrapped keys, which are the only copy (the KMS
// is stateless). Nothing encrypted under them can be decrypted again, on any
// device. Each function returns the writes for the caller's transaction, so they
// commit with its audit event.
//
// The project and group rows stay, with their names, because envelopeDelivery
// rows point at them and the audit trail must still say what was deleted. Setting
// archivedAt as well means every query for live rows (archivedAt: null) already
// leaves them out.

type GroupScope = { groupId: string } | { group: { projectId: string } };

function groupContentWrites(scope: GroupScope) {
  return [
    cipseqPrisma.deviceEnvelope.deleteMany({ where: scope }),
    cipseqPrisma.groupDevice.deleteMany({ where: scope }),
    cipseqPrisma.groupInvitation.deleteMany({ where: scope }),
    cipseqPrisma.groupMember.deleteMany({ where: scope }),
    cipseqPrisma.envelopeJob.deleteMany({ where: scope }),
    cipseqPrisma.groupKeyVersion.deleteMany({ where: scope }),
    cipseqPrisma.groupKeys.deleteMany({ where: scope }),
  ];
}

export function groupDeletionWrites(
  group: { id: string; archivedAt: Date | null },
  now = new Date(),
) {
  return [
    ...groupContentWrites({ groupId: group.id }),
    cipseqPrisma.group.update({
      where: { id: group.id },
      data: { deletedAt: now, archivedAt: group.archivedAt ?? now },
    }),
  ];
}

// Every group in the project goes too, archived ones included.
export function projectDeletionWrites(
  project: { id: string; archivedAt: Date | null },
  now = new Date(),
) {
  return [
    ...groupContentWrites({ group: { projectId: project.id } }),
    cipseqPrisma.group.updateMany({
      where: { projectId: project.id, archivedAt: null },
      data: { archivedAt: now },
    }),
    cipseqPrisma.group.updateMany({
      where: { projectId: project.id, deletedAt: null },
      data: { deletedAt: now },
    }),
    cipseqPrisma.projectKeyVersion.deleteMany({
      where: { projectId: project.id },
    }),
    cipseqPrisma.projectKeys.deleteMany({ where: { projectId: project.id } }),
    cipseqPrisma.project.update({
      where: { id: project.id },
      data: { deletedAt: now, archivedAt: project.archivedAt ?? now },
    }),
  ];
}

// The device's owner deletes it. Run after it has been revoked everywhere
// (deviceEverywhereWrites), in the same transaction. The device row and its
// certificates stay: envelopeDelivery points at the device, and the certificate
// serial on each delivery is only meaningful with them. The id can't be
// registered again.
export function deviceDeletionWrites(deviceId: string, now = new Date()) {
  return [
    cipseqPrisma.deviceEnvelope.deleteMany({ where: { deviceId } }),
    cipseqPrisma.groupDevice.deleteMany({ where: { deviceId } }),
    cipseqPrisma.deviceCertificateAttempt.deleteMany({ where: { deviceId } }),
    cipseqPrisma.deviceCertificateNotice.deleteMany({ where: { deviceId } }),
    // Fails with P2025 if a concurrent request deleted it first, so it's deleted
    // and audited once.
    cipseqPrisma.device.update({
      where: { id: deviceId, deletedAt: null },
      data: { deletedAt: now },
    }),
  ];
}

// The project admin types the name to confirm, as the dialog asks. Exact match,
// so a stray request can't delete by accident.
export function confirmsName(name: string, confirmName: string): boolean {
  return name === confirmName;
}
