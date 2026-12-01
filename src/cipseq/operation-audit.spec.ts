import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  displayOutcome,
  isSameFetch,
  itemHashRefusal,
  type OperationResult,
  recordOperationResult,
  RESULT_TIMEOUT_MS,
} from './operation-audit.js';

const mocks = vi.hoisted(() => ({
  envelopeDelivery: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    updateMany: vi.fn(),
  },
}));

vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: { envelopeDelivery: mocks.envelopeDelivery },
}));

const ITEM = `ih1.${'A'.repeat(43)}`;
const OTHER_ITEM = `ih1.${'B'.repeat(43)}`;
const REQUEST_ID = '0b9f6c2e-4d1a-4c3b-9e8f-7a6b5c4d3e2f';
const DEVICE = 'dvc_1';

describe('displayOutcome', () => {
  const createdAt = new Date('2026-11-30T10:00:00.000Z');
  const at = (ms: number) => new Date(createdAt.getTime() + ms);

  it('keeps PENDING for 10 minutes, then shows UNKNOWN', () => {
    expect(
      displayOutcome({ outcome: 'PENDING', createdAt }, at(RESULT_TIMEOUT_MS)),
    ).toBe('PENDING');
    expect(
      displayOutcome(
        { outcome: 'PENDING', createdAt },
        at(RESULT_TIMEOUT_MS + 1),
      ),
    ).toBe('UNKNOWN');
  });

  it('shows a reported result, however late', () => {
    expect(
      displayOutcome({ outcome: 'SUCCEEDED', createdAt }, at(86_400_000)),
    ).toBe('SUCCEEDED');
    expect(displayOutcome({ outcome: 'FAILED', createdAt }, at(1))).toBe(
      'FAILED',
    );
  });

  it('has nothing for an engine that never reports', () => {
    expect(
      displayOutcome({ outcome: null, createdAt }, at(86_400_000)),
    ).toBeNull();
  });
});

describe('isSameFetch', () => {
  const requestedAt = new Date('2026-11-30T10:00:00.000Z');
  const stored = {
    operation: 'DECRYPT' as const,
    userId: 'u1',
    deviceId: DEVICE,
    groupId: 'g1',
    gdekVersion: 7,
    dataKind: 'FILE' as const,
    mimeType: 'application/pdf',
    sizeBytes: 482113n,
    itemHash: ITEM,
    requestedAt,
  };
  const fetch = {
    operation: 'DECRYPT' as const,
    userId: 'u1',
    deviceId: DEVICE,
    groupId: 'g1',
    gdekVersion: 7,
    audit: {
      requestId: REQUEST_ID,
      dataKind: 'FILE' as const,
      mimeType: 'application/pdf',
      sizeBytes: 482113,
      itemHash: ITEM,
      requestedAt: new Date(requestedAt),
    },
  };

  it('recognises the same body from the same device', () => {
    expect(isSameFetch(stored, fetch)).toBe(true);
  });

  it.each([
    ['another device', { deviceId: 'dvc_2' }],
    ['another user', { userId: 'u2' }],
    ['another group', { groupId: 'g2' }],
    ['another key version', { gdekVersion: 6 }],
    ['another operation', { operation: 'ENCRYPT' as const }],
  ])('refuses %s', (_, change) => {
    expect(isSameFetch(stored, { ...fetch, ...change })).toBe(false);
  });

  it.each([
    ['size', { sizeBytes: 482114 }],
    ['kind', { dataKind: 'TEXT' as const, mimeType: undefined }],
    ['media type', { mimeType: 'image/png' }],
    ['request time', { requestedAt: new Date(requestedAt.getTime() + 1) }],
    ['item', { itemHash: OTHER_ITEM }],
  ])('refuses another %s', (_, change) => {
    expect(
      isSameFetch(stored, { ...fetch, audit: { ...fetch.audit, ...change } }),
    ).toBe(false);
  });

  it("ignores an encrypt's itemHash, which its result filled in", () => {
    expect(
      isSameFetch(
        { ...stored, operation: 'ENCRYPT', itemHash: ITEM },
        {
          ...fetch,
          operation: 'ENCRYPT',
          gdekVersion: undefined,
          audit: { ...fetch.audit, itemHash: undefined },
        },
      ),
    ).toBe(true);
  });
});

describe('itemHashRefusal', () => {
  const result = (
    status: 'SUCCEEDED' | 'FAILED',
    itemHash?: string,
  ): OperationResult => ({
    status,
    itemHash,
    errorCode: status === 'FAILED' ? 'auth_failed' : undefined,
    durationMs: 1,
    completedAt: new Date(),
  });

  it('wants it only for an encrypt that succeeded', () => {
    expect(itemHashRefusal('ENCRYPT', result('SUCCEEDED', ITEM))).toBeNull();
    expect(itemHashRefusal('ENCRYPT', result('SUCCEEDED'))).toMatch(/required/);
    expect(itemHashRefusal('ENCRYPT', result('FAILED'))).toBeNull();
    expect(itemHashRefusal('DECRYPT', result('SUCCEEDED'))).toBeNull();
    expect(itemHashRefusal('DECRYPT', result('SUCCEEDED', ITEM))).toMatch(
      /decrypt fetch/,
    );
  });
});

describe('recordOperationResult', () => {
  const completedAt = new Date('2026-11-30T10:00:00.041Z');
  const succeeded: OperationResult = {
    status: 'SUCCEEDED',
    itemHash: ITEM,
    durationMs: 41,
    completedAt,
  };
  const pendingEncrypt = {
    deviceId: DEVICE,
    operation: 'ENCRYPT',
    outcome: 'PENDING',
    errorCode: null,
    durationMs: null,
    completedAt: null,
    itemHash: null,
  };
  const reported = {
    ...pendingEncrypt,
    outcome: 'SUCCEEDED',
    durationMs: 41,
    completedAt: new Date(completedAt),
    itemHash: ITEM,
  };
  const now = new Date('2026-11-30T10:00:01.000Z');

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('stores a result on its pending row, with the gateway time', async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(pendingEncrypt);
    mocks.envelopeDelivery.updateMany.mockResolvedValue({ count: 1 });

    await recordOperationResult(DEVICE, REQUEST_ID, succeeded, now);

    expect(mocks.envelopeDelivery.updateMany).toHaveBeenCalledWith({
      where: { requestId: REQUEST_ID, deviceId: DEVICE, outcome: 'PENDING' },
      data: {
        outcome: 'SUCCEEDED',
        errorCode: null,
        durationMs: 41,
        completedAt,
        reportedAt: now,
        itemHash: ITEM,
      },
    });
  });

  it("never overwrites a decrypt's itemHash", async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue({
      ...pendingEncrypt,
      operation: 'DECRYPT',
      itemHash: ITEM,
    });
    mocks.envelopeDelivery.updateMany.mockResolvedValue({ count: 1 });

    await recordOperationResult(
      DEVICE,
      REQUEST_ID,
      {
        status: 'FAILED',
        errorCode: 'auth_failed',
        durationMs: 37,
        completedAt,
      },
      now,
    );

    expect(
      mocks.envelopeDelivery.updateMany.mock.calls[0][0].data,
    ).not.toHaveProperty('itemHash');
  });

  it.each([
    ['an unknown id', null],
    ["another device's row", { ...pendingEncrypt, deviceId: 'dvc_2' }],
    ["an old engine's row", { ...pendingEncrypt, outcome: null }],
  ])('answers 404 for %s', async (_, row) => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(row);

    await expect(
      recordOperationResult(DEVICE, REQUEST_ID, succeeded, now),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.envelopeDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('answers 400 for an itemHash that does not fit, only once the row is found', async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(pendingEncrypt);

    await expect(
      recordOperationResult(
        DEVICE,
        REQUEST_ID,
        { ...succeeded, itemHash: undefined },
        now,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.envelopeDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('accepts the same result again, changing nothing', async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(reported);
    mocks.envelopeDelivery.findUniqueOrThrow.mockResolvedValue(reported);

    await recordOperationResult(DEVICE, REQUEST_ID, succeeded, now);

    expect(mocks.envelopeDelivery.updateMany).not.toHaveBeenCalled();
  });

  it('answers 409 to a different result', async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(reported);
    mocks.envelopeDelivery.findUniqueOrThrow.mockResolvedValue(reported);

    await expect(
      recordOperationResult(
        DEVICE,
        REQUEST_ID,
        { ...succeeded, durationMs: 42 },
        now,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('compares against the winner when a retry lost the race', async () => {
    mocks.envelopeDelivery.findUnique.mockResolvedValue(pendingEncrypt);
    mocks.envelopeDelivery.updateMany.mockResolvedValue({ count: 0 });
    mocks.envelopeDelivery.findUniqueOrThrow.mockResolvedValue(reported);

    await expect(
      recordOperationResult(DEVICE, REQUEST_ID, succeeded, now),
    ).resolves.toBeUndefined();
  });
});
