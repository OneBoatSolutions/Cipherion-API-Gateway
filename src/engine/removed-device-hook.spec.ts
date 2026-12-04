import type { FastifyReply, FastifyRequest } from 'fastify';
import { removedDeviceHook } from './engine-app.js';

const peers = vi.hoisted(() => ({ devicePeer: vi.fn() }));
vi.mock('./device-peer.js', () => peers);

const refusals = vi.hoisted(() => ({ noteRemovedDeviceAttempt: vi.fn() }));
vi.mock('../cipseq/access-refusals.js', () => refusals);

const request = {} as FastifyRequest;
const reply = (statusCode: number) => ({ statusCode }) as FastifyReply;
const peer = { deviceId: 'dvc_1', serial: 'abc' };

describe('removedDeviceHook', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    peers.devicePeer.mockReturnValue(peer);
  });

  it.each([200, 404, 409, 429, 503])('ignores a %i', async (status) => {
    await removedDeviceHook(request, reply(status));

    expect(refusals.noteRemovedDeviceAttempt).not.toHaveBeenCalled();
  });

  // 401: the session ended before the certificate was looked at.
  it.each([401, 403, 495])(
    'checks the certificate of a refused %i',
    async (status) => {
      await removedDeviceHook(request, reply(status));

      expect(refusals.noteRemovedDeviceAttempt).toHaveBeenCalledWith(peer);
    },
  );

  it('ignores a connection without a certificate from our CAs', async () => {
    peers.devicePeer.mockImplementation(() => {
      throw new Error('no certificate');
    });

    await removedDeviceHook(request, reply(401));

    expect(refusals.noteRemovedDeviceAttempt).not.toHaveBeenCalled();
  });

  it('never throws, so a failed record changes nothing', async () => {
    refusals.noteRemovedDeviceAttempt.mockRejectedValue(new Error('db down'));

    await expect(
      removedDeviceHook(request, reply(495)),
    ).resolves.toBeUndefined();
  });
});
