import { BadRequestException } from '@nestjs/common';
import { validationPipe } from '../app.setup.js';
import {
  DecryptEnvelopeDto,
  EncryptEnvelopeDto,
  isDeviceTimestamp,
  operationAuditOf,
  OperationParams,
  OperationResultDto,
  operationResultOf,
} from './crypto.dto.js';

const GROUP_ID = 'e8e1e0f4-786d-474b-8dbf-007b5fe8b249';
const REQUEST_ID = '0b9f6c2e-4d1a-4c3b-9e8f-7a6b5c4d3e2f';
// The guide's test vector.
const ITEM_HASH = 'ih1.GsrWLAgyaOF6B9rk1TuEYFgw8ulLQvJ37QIgpKNmoJI';
const AT = '2026-11-30T10:00:00.000Z';

const pipe = validationPipe();

const parse = <T>(metatype: new () => T, value: object, type = 'body') =>
  pipe.transform(value, {
    type: type as 'body',
    metatype,
  }) as Promise<T>;

const encryptBody = {
  requestId: REQUEST_ID,
  groupId: GROUP_ID,
  dataKind: 'FILE',
  mimeType: 'application/pdf',
  sizeBytes: 482113,
  requestedAt: AT,
};

const decryptBody = {
  requestId: '01936f3e-8a2b-7c4d-9e5f-6a7b8c9d0e1f',
  groupId: GROUP_ID,
  gdekVersion: 7,
  itemHash: ITEM_HASH,
  dataKind: 'TEXT',
  sizeBytes: 5,
  requestedAt: AT,
};

// The whole path a fetch body takes: the global pipe, then the cross-field rules.
const encrypt = async (body: object) =>
  operationAuditOf(await parse(EncryptEnvelopeDto, body), 'ENCRYPT');
const decrypt = async (body: object) =>
  operationAuditOf(await parse(DecryptEnvelopeDto, body), 'DECRYPT');

describe('isDeviceTimestamp', () => {
  it('accepts UTC with milliseconds only', () => {
    expect(isDeviceTimestamp(AT)).toBe(true);
    expect(isDeviceTimestamp('2026-11-30T10:00:00Z')).toBe(false);
    expect(isDeviceTimestamp('2026-11-30T10:00:00.000+01:00')).toBe(false);
    expect(isDeviceTimestamp('2026-02-30T10:00:00.000Z')).toBe(false);
    expect(isDeviceTimestamp(1764496800000)).toBe(false);
  });
});

describe('envelope fetch bodies', () => {
  it("still accepts today's bodies, with no audit", async () => {
    await expect(encrypt({ groupId: GROUP_ID })).resolves.toBeUndefined();
    await expect(
      decrypt({ groupId: GROUP_ID, gdekVersion: 7 }),
    ).resolves.toBeUndefined();
  });

  it("reads the guide's encrypt and decrypt examples", async () => {
    await expect(encrypt(encryptBody)).resolves.toEqual({
      requestId: REQUEST_ID,
      dataKind: 'FILE',
      mimeType: 'application/pdf',
      sizeBytes: 482113,
      itemHash: undefined,
      requestedAt: new Date(AT),
    });
    await expect(decrypt(decryptBody)).resolves.toMatchObject({
      itemHash: ITEM_HASH,
      dataKind: 'TEXT',
      sizeBytes: 5,
    });
  });

  it('accepts an ihf1 itemHash as well as ih1', async () => {
    const itemHash = ITEM_HASH.replace('ih1.', 'ihf1.');
    await expect(decrypt({ ...decryptBody, itemHash })).resolves.toMatchObject({
      itemHash,
    });
  });

  it.each([
    [
      'an itemHash on encrypt',
      () => encrypt({ ...encryptBody, itemHash: ITEM_HASH }),
    ],
    ['an unknown field', () => encrypt({ ...encryptBody, fileName: 'a.pdf' })],
    [
      'a mimeType with TEXT',
      () => encrypt({ ...encryptBody, dataKind: 'TEXT' }),
    ],
    [
      'a mimeType with STREAM',
      () =>
        decrypt({ ...decryptBody, dataKind: 'STREAM', mimeType: 'text/plain' }),
    ],
    [
      'a missing itemHash on decrypt',
      () => decrypt({ ...decryptBody, itemHash: undefined }),
    ],
    [
      'a missing dataKind',
      () =>
        encrypt({ ...encryptBody, dataKind: undefined, mimeType: undefined }),
    ],
    [
      'a missing sizeBytes',
      () => encrypt({ ...encryptBody, sizeBytes: undefined }),
    ],
    [
      'a missing requestedAt',
      () => encrypt({ ...encryptBody, requestedAt: undefined }),
    ],
    [
      'audit fields without a requestId',
      () => encrypt({ ...encryptBody, requestId: undefined }),
    ],
    ['a null requestId', () => encrypt({ ...encryptBody, requestId: null })],
    [
      'a requestId that is not a UUID',
      () =>
        encrypt({ ...encryptBody, requestId: 'req_3q2-7wAAAAAAAAAAAAAAAA' }),
    ],
    [
      'an uppercase requestId',
      () => encrypt({ ...encryptBody, requestId: REQUEST_ID.toUpperCase() }),
    ],
    [
      'a requestId without hyphens',
      () =>
        encrypt({ ...encryptBody, requestId: REQUEST_ID.replaceAll('-', '') }),
    ],
    [
      'an unknown dataKind',
      () => encrypt({ ...encryptBody, dataKind: 'OTHER', mimeType: undefined }),
    ],
    [
      'an upper-case mimeType',
      () => encrypt({ ...encryptBody, mimeType: 'Application/PDF' }),
    ],
    ['a negative size', () => encrypt({ ...encryptBody, sizeBytes: -1 })],
    ['a fractional size', () => encrypt({ ...encryptBody, sizeBytes: 1.5 })],
    ['a size past 2^53', () => encrypt({ ...encryptBody, sizeBytes: 2 ** 53 })],
    ['a size as a string', () => encrypt({ ...encryptBody, sizeBytes: '5' })],
    [
      'a local time',
      () =>
        encrypt({
          ...encryptBody,
          requestedAt: '2026-11-30T10:00:00.000+01:00',
        }),
    ],
    [
      'an ih2 itemHash',
      () =>
        decrypt({
          ...decryptBody,
          itemHash: ITEM_HASH.replace('ih1.', 'ih2.'),
        }),
    ],
  ])('refuses %s with 400', async (_, call) => {
    await expect(call()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows the largest safe size and an empty one', async () => {
    await expect(
      encrypt({ ...encryptBody, sizeBytes: Number.MAX_SAFE_INTEGER }),
    ).resolves.toBeDefined();
    await expect(
      encrypt({
        ...encryptBody,
        dataKind: 'TEXT',
        mimeType: undefined,
        sizeBytes: 0,
      }),
    ).resolves.toBeDefined();
  });
});

describe('operation results', () => {
  const result = (body: object) =>
    parse(OperationResultDto, body).then(operationResultOf);

  const succeeded = {
    status: 'SUCCEEDED',
    itemHash: ITEM_HASH,
    durationMs: 41,
    completedAt: '2026-11-30T10:00:00.041Z',
  };
  const failed = {
    status: 'FAILED',
    errorCode: 'auth_failed',
    durationMs: 37,
    completedAt: '2026-11-30T10:00:00.037Z',
  };

  it("reads the guide's examples", async () => {
    await expect(result(succeeded)).resolves.toEqual({
      status: 'SUCCEEDED',
      itemHash: ITEM_HASH,
      errorCode: undefined,
      durationMs: 41,
      completedAt: new Date('2026-11-30T10:00:00.041Z'),
    });
    await expect(result(failed)).resolves.toMatchObject({
      errorCode: 'auth_failed',
    });
  });

  it('accepts a new engine error code without a gateway change', async () => {
    await expect(
      result({ ...failed, errorCode: 'some_new_code' }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['FAILED without errorCode', { ...failed, errorCode: undefined }],
    ['SUCCEEDED with errorCode', { ...succeeded, errorCode: 'internal' }],
    ['FAILED with itemHash', { ...failed, itemHash: ITEM_HASH }],
    ['an unknown status', { ...failed, status: 'CANCELLED' }],
    ['a free-text errorCode', { ...failed, errorCode: 'Key failed to open' }],
    ['a duration over an hour', { ...failed, durationMs: 3_600_001 }],
    ['a negative duration', { ...failed, durationMs: -1 }],
    ['a missing completedAt', { ...failed, completedAt: undefined }],
    ['an unknown field', { ...failed, reason: 'tag mismatch' }],
  ])('refuses %s with 400', async (_, body) => {
    await expect(result(body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('checks the requestId in the path', async () => {
    await expect(
      parse(OperationParams, { requestId: REQUEST_ID }, 'param'),
    ).resolves.toEqual({ requestId: REQUEST_ID });
    await expect(
      parse(OperationParams, { requestId: '../../x' }, 'param'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
