import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { DevicePeer } from '../engine/device-peer.js';
import type { CryptoOperation } from '../generated/cipseq/enums.js';
import {
  type AccessAlert,
  recordGroupRefusal,
  sendAccessAlerts,
} from './access-refusals.js';
import { auditEvent } from './audit.js';
import { isUniqueViolation } from './cipseq-errors.js';
import { checkCertificate } from './device-certificates.js';
import { type CipSeqTransaction, withDeviceLock } from './device-lock.js';
import { isSameFetch, type OperationAudit } from './operation-audit.js';
import { usageRefusal } from './plan-limits.js';

const REUSED_REQUEST_ID = () =>
  new ConflictException('This requestId was already used for another request.');

// How long the engine waits while the background job creates a new envelope. A
// 10,000-device job takes about 5 minutes.
const ENVELOPE_NOT_READY_RETRY_AFTER_SECONDS = 30;

export interface EnvelopeDelivery {
  requestId: string;
  // Derived, because the stored row has no status.
  status: 'APPROVED' | 'SUPERSEDED';
  // The signed envelope, unchanged. The engine verifies its signature, so no value
  // inside it may ever change. Metadata goes beside it.
  envelope: unknown;
}

interface DeliveryRequest {
  peer: DevicePeer;
  userId: string;
  operation: CryptoOperation;
  groupId: string;
  // Absent for encrypt, which always uses the current version.
  gdekVersion?: number;
  // The master account has no monthly limit (isMaster in plan-limits.ts).
  master: boolean;
  // Sent by an engine with its operation audit on: its own requestId and what it
  // protects. Absent for today's bodies, which get a gateway UUID.
  audit?: OperationAudit;
  // From the X-Cipseq-Engine-Version header, already checked.
  engineVersion?: string;
}

// The same fetch again (for example after the engine renewed its certificate on
// a 495) gets the same answer, without a new row, so it isn't counted against
// the usage cap or the metrics a second time. Anything else under that id is 409.
async function repeatDelivery(
  tx: CipSeqTransaction,
  request: DeliveryRequest & { audit: OperationAudit },
): Promise<EnvelopeDelivery | HttpException | null> {
  const row = await tx.envelopeDelivery.findUnique({
    where: { requestId: request.audit.requestId },
    select: {
      operation: true,
      status: true,
      userId: true,
      deviceId: true,
      groupId: true,
      gdekVersion: true,
      dataKind: true,
      mimeType: true,
      sizeBytes: true,
      itemHash: true,
      requestedAt: true,
    },
  });
  if (!row) {
    return null;
  }
  if (
    !isSameFetch(row, {
      operation: request.operation,
      userId: request.userId,
      deviceId: request.peer.deviceId,
      groupId: request.groupId,
      gdekVersion: request.gdekVersion,
      audit: request.audit,
    })
  ) {
    return REUSED_REQUEST_ID();
  }
  // Checked again: the device may have left the group since.
  const envelope = await loadEnvelope(
    tx,
    row.groupId,
    row.deviceId,
    row.gdekVersion,
  );
  if (!envelope) {
    return new NotFoundException();
  }
  return {
    requestId: request.audit.requestId,
    status: row.status,
    envelope: JSON.parse(envelope.envelopeJson) as unknown,
  };
}

// Written only when it changes, so a fetch doesn't usually update the device row.
async function noteEngineVersion(
  tx: CipSeqTransaction,
  deviceId: string,
  engineVersion: string,
): Promise<void> {
  await tx.device.updateMany({
    where: {
      id: deviceId,
      OR: [{ engineVersion: null }, { engineVersion: { not: engineVersion } }],
    },
    data: { engineVersion },
  });
}

function loadEnvelope(
  tx: CipSeqTransaction,
  groupId: string,
  deviceId: string,
  version: number,
) {
  return tx.deviceEnvelope.findFirst({
    where: {
      groupId,
      deviceId,
      envelopeVersion: version,
      deletedAt: null,
      device: {
        status: 'ACTIVE',
        groups: { some: { groupId, status: 'APPROVED' } },
      },
      group: { archivedAt: null, project: { archivedAt: null } },
    },
    select: { envelopeJson: true },
  });
}

// Refusals are returned, not thrown, so the transaction commits what it recorded.
// Alerts go into `alerts`, to be sent after the commit.
async function deliver(
  tx: CipSeqTransaction,
  request: DeliveryRequest,
  alerts: AccessAlert[],
): Promise<EnvelopeDelivery | HttpException> {
  const {
    peer,
    userId,
    operation,
    groupId,
    gdekVersion,
    master,
    audit,
    engineVersion,
  } = request;
  // Under the lock, so that a revocation can't race the guard's check.
  const certificate = await checkCertificate(peer, userId, tx);
  if (certificate instanceof HttpException) {
    return certificate;
  }

  if (audit) {
    // The device lock orders this device's fetches, so a repeat always finds
    // the first one's row once it has committed.
    const repeated = await repeatDelivery(tx, { ...request, audit });
    if (repeated) {
      return repeated;
    }
  }

  const group = await tx.group.findFirst({
    where: { id: groupId, archivedAt: null, project: { archivedAt: null } },
    select: {
      projectId: true,
      keys: { select: { currentGdekVersion: true } },
    },
  });
  if (!group?.keys) {
    return new NotFoundException();
  }
  const current = group.keys.currentGdekVersion;
  const version = gdekVersion ?? current;

  const row = await loadEnvelope(tx, groupId, peer.deviceId, version);
  if (!row) {
    const approved = await tx.groupDevice.findFirst({
      where: {
        groupId,
        deviceId: peer.deviceId,
        status: 'APPROVED',
        device: { status: 'ACTIVE' },
      },
      select: { id: true },
    });
    if (!approved) {
      // A live group this device isn't approved for: recorded, and the group's
      // admins alerted once the transaction commits. The answer stays the same
      // 404, so the device learns nothing about the group.
      alerts.push(
        ...(await recordGroupRefusal(tx, {
          userId,
          deviceId: peer.deviceId,
          groupId,
          projectId: group.projectId,
          operation,
          itemHash: audit?.itemHash,
          certificateSerial: peer.serial,
        })),
      );
      return new NotFoundException();
    }
    // An approved device asking for a version it has no envelope for.
    if (gdekVersion !== undefined) {
      return new NotFoundException();
    }
    // Still being created after a rotation or approval. Never fall back to an
    // older version here: encrypting with one would use a retired key.
    return new ServiceUnavailableException({
      statusCode: 503,
      message: 'The envelope for the current key is not ready yet.',
      retryAfter: ENVELOPE_NOT_READY_RETRY_AFTER_SECONDS,
    });
  }

  // Last, so a certificate, 404 or not-ready answer isn't hidden behind it. A
  // refusal writes no delivery row, so it doesn't count.
  if (!master) {
    const refusal = await usageRefusal(tx, userId, operation);
    if (refusal) {
      return refusal;
    }
  }

  // The engine's own id, echoed back unchanged: the engine refuses an answer
  // with any other. A gateway UUID for an engine that sends none.
  const requestId = audit?.requestId ?? randomUUID();
  const status = version === current ? 'APPROVED' : 'SUPERSEDED';
  const auditRow = await auditEvent(
    userId,
    'device.envelope_delivered',
    group.projectId,
    {
      deviceId: peer.deviceId,
      groupId,
      gdekVersion: version,
      requestId,
      operation,
    },
    tx,
  );
  // What the metrics count. Same transaction as the audit row it links to, so
  // both commit or neither does.
  await tx.envelopeDelivery.create({
    data: {
      requestId,
      auditEventId: auditRow.id,
      operation,
      status,
      userId,
      deviceId: peer.deviceId,
      groupId,
      projectId: group.projectId,
      gdekVersion: version,
      certificateSerial: peer.serial,
      engineVersion: engineVersion ?? null,
      ...(audit && {
        dataKind: audit.dataKind,
        mimeType: audit.mimeType ?? null,
        sizeBytes: BigInt(audit.sizeBytes),
        itemHash: audit.itemHash ?? null,
        requestedAt: audit.requestedAt,
        outcome: 'PENDING',
      }),
    },
  });
  if (engineVersion) {
    await noteEngineVersion(tx, peer.deviceId, engineVersion);
  }
  return {
    requestId,
    status,
    envelope: JSON.parse(row.envelopeJson) as unknown,
  };
}

export async function deliverEnvelope(
  request: DeliveryRequest,
): Promise<EnvelopeDelivery> {
  let outcome: EnvelopeDelivery | HttpException;
  const alerts: AccessAlert[] = [];
  try {
    outcome = await withDeviceLock(request.peer.deviceId, (tx) => {
      // A retried transaction starts over.
      alerts.length = 0;
      return deliver(tx, request, alerts);
    });
  } catch (error) {
    // Another device's fetch took this requestId first: each device has its
    // own lock, so only the unique index catches it. The transaction rolled
    // back, so nothing was written for this one.
    if (request.audit && isUniqueViolation(error)) {
      throw REUSED_REQUEST_ID();
    }
    throw error;
  }
  // Committed, so the alerts are real.
  sendAccessAlerts(alerts);
  if (outcome instanceof HttpException) {
    throw outcome;
  }
  return outcome;
}
