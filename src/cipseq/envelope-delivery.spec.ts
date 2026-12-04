import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DevicePeer } from '../engine/device-peer.js';
import { deliverEnvelope } from './envelope-delivery.js';

const tx = vi.hoisted(() => ({
  group: { findFirst: vi.fn() },
  deviceEnvelope: { findFirst: vi.fn() },
  groupDevice: { findFirst: vi.fn() },
  envelopeDelivery: { findUnique: vi.fn() },
}));
vi.mock('./device-lock.js', () => ({
  withDeviceLock: (_deviceId: string, work: (client: unknown) => unknown) =>
    work(tx),
}));
vi.mock('./device-certificates.js', () => ({
  checkCertificate: vi.fn().mockResolvedValue({}),
}));
vi.mock('./plan-limits.js', () => ({ usageRefusal: vi.fn() }));

const refusals = vi.hoisted(() => ({
  recordGroupRefusal: vi.fn(),
  sendAccessAlerts: vi.fn(),
}));
vi.mock('./access-refusals.js', () => refusals);

const peer = {
  deviceId: 'dvc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  serial: 'abc',
} as DevicePeer;
const groupId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const itemHash = 'ih1.GsrWLAgyaOF6B9rk1TuEYFgw8ulLQvJ37QIgpKNmoJI';
const alert = { recipientUserId: 'admin-1' };

const decrypt = (gdekVersion?: number) =>
  deliverEnvelope({
    peer,
    userId: 'member-1',
    operation: 'DECRYPT',
    groupId,
    gdekVersion,
    master: true,
    audit: {
      requestId: '0b9f6c2e-4d1a-4c3b-9e8f-7a6b5c4d3e2f',
      dataKind: 'TEXT',
      sizeBytes: 10,
      itemHash,
      requestedAt: new Date(),
    } as never,
  });

describe('deliverEnvelope refusals', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tx.group.findFirst.mockResolvedValue({
      projectId,
      keys: { currentGdekVersion: 3 },
    });
    tx.deviceEnvelope.findFirst.mockResolvedValue(null);
    tx.groupDevice.findFirst.mockResolvedValue(null);
    tx.envelopeDelivery.findUnique.mockResolvedValue(null);
    refusals.recordGroupRefusal.mockResolvedValue([alert]);
  });

  // The engine sends the token's key version on a decrypt, so this is the
  // usual case: opening an item from a group the device isn't approved for.
  it.each([
    ['a decrypt with a key version', 2],
    ['an encrypt-style fetch without one', undefined],
  ])(
    'records %s from an unapproved device, still answers 404, and alerts after the commit',
    async (_name, gdekVersion) => {
      await expect(decrypt(gdekVersion)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(refusals.recordGroupRefusal).toHaveBeenCalledWith(tx, {
        userId: 'member-1',
        deviceId: peer.deviceId,
        groupId,
        projectId,
        operation: 'DECRYPT',
        itemHash,
        certificateSerial: 'abc',
      });
      expect(refusals.sendAccessAlerts).toHaveBeenCalledWith([alert]);
    },
  );

  it('records nothing for an unknown or archived group', async () => {
    tx.group.findFirst.mockResolvedValue(null);

    await expect(decrypt(2)).rejects.toBeInstanceOf(NotFoundException);
    expect(refusals.recordGroupRefusal).not.toHaveBeenCalled();
  });

  it('records nothing for an approved device missing an older version', async () => {
    tx.groupDevice.findFirst.mockResolvedValue({ id: 'row' });

    await expect(decrypt(2)).rejects.toBeInstanceOf(NotFoundException);
    expect(refusals.recordGroupRefusal).not.toHaveBeenCalled();
    expect(refusals.sendAccessAlerts).toHaveBeenCalledWith([]);
  });

  it('records nothing while an approved device waits for its new envelope', async () => {
    tx.groupDevice.findFirst.mockResolvedValue({ id: 'row' });

    await expect(decrypt()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(refusals.recordGroupRefusal).not.toHaveBeenCalled();
  });
});
