import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { limitsLifted } from '../lib/limits-lifted.js';
import { countInWindow } from '../lib/rate-limit.js';

// One device can't queue up on its own lock and hold every pooled connection. This
// is on top of the attempt limits in the database, which only count once a request
// has the lock.
const DEVICE_REQUESTS_PER_MINUTE = 60;
// Port 3443 is public, so this runs before any session or database work. It's high
// because many devices can share one office IP. A firewall connection limit is
// still needed in front of it, because this can't stop TLS handshakes.
const IP_REQUESTS_PER_MINUTE = 600;
const WINDOW_SECONDS = 60;

const countRequest = (key: string) => countInWindow(key, WINDOW_SECONDS);

// Each operation sends a fetch and then reports its result. Results are counted
// apart, so they never use up the fetches' budget. A result takes no device lock.
export type DeviceRequestBucket = 'requests' | 'results';

const BUCKET_KEYS: Record<DeviceRequestBucket, string> = {
  requests: 'cipseq:engine-device',
  results: 'cipseq:engine-device-results',
};

// Fails closed, like the session store: without Redis the limit can't be enforced.
export async function assertDeviceRequestLimit(
  deviceId: string,
  bucket: DeviceRequestBucket = 'requests',
): Promise<void> {
  // Off while every rate limit is lifted for flood testing (staging only).
  if (limitsLifted()) {
    return;
  }
  let count: number;
  try {
    count = await countRequest(`${BUCKET_KEYS[bucket]}:${deviceId}`);
  } catch {
    throw new ServiceUnavailableException(
      'Unavailable. Please try again shortly.',
    );
  }
  if (count > DEVICE_REQUESTS_PER_MINUTE) {
    throw new HttpException(
      {
        statusCode: 429,
        message: 'Too many requests.',
        retryAfter: WINDOW_SECONDS,
      },
      429,
    );
  }
}

// A Fastify hook runs before Nest's exception filters, so it answers directly. The
// app sets trustProxy to false, so request.ip is the socket's address.
export async function ipRequestLimitHook(
  request: Pick<FastifyRequest, 'ip'>,
  reply: FastifyReply,
): Promise<void> {
  if (limitsLifted()) {
    return;
  }
  let count: number;
  try {
    count = await countRequest(`cipseq:engine-ip:${request.ip}`);
  } catch {
    await reply.code(503).send({
      statusCode: 503,
      message: 'Unavailable. Please try again shortly.',
    });
    return;
  }
  if (count > IP_REQUESTS_PER_MINUTE) {
    await reply
      .code(429)
      .header('Retry-After', String(WINDOW_SECONDS))
      .send({ statusCode: 429, message: 'Too many requests.' });
  }
}
