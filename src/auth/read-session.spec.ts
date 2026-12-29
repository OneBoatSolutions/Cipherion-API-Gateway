import { createHmac } from 'node:crypto';
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { APIError } from 'better-auth/api';
import { readSession } from './read-session.js';

const SECRET = 'a-test-secret-of-at-least-32-characters';
const COOKIE = '__Secure-better-auth.session_token';

const { findSession, deleteSession } = vi.hoisted(() => ({
  findSession: vi.fn(),
  deleteSession: vi.fn(),
}));

vi.mock('../auth.js', () => ({
  auth: {
    $context: Promise.resolve({
      secret: 'a-test-secret-of-at-least-32-characters',
      authCookies: {
        sessionToken: { name: '__Secure-better-auth.session_token' },
      },
      internalAdapter: { findSession, deleteSession },
    }),
  },
}));

const sign = (token: string, secret = SECRET) =>
  `${token}.${createHmac('sha256', secret).update(token).digest('base64')}`;
const cookie = (value: string) => `${COOKIE}=${encodeURIComponent(value)}`;
const found = (expiresAt = new Date(Date.now() + 60_000)) => ({
  user: { id: 'user-1' },
  session: { id: 'session-1', expiresAt },
});

describe('readSession', () => {
  beforeEach(() => {
    findSession.mockReset().mockResolvedValue(found());
    deleteSession.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['a bearer token', { authorization: `Bearer ${sign('abc')}` }],
    [
      'an encoded bearer token',
      { authorization: `bearer  ${encodeURIComponent(sign('abc'))}` },
    ],
    ['a cookie', { cookie: `a=1; ${cookie(sign('abc'))}; b=2` }],
    ['a quoted cookie', { cookie: `${COOKIE}="${sign('abc')}"` }],
    [
      'the first of two cookies',
      { cookie: `${cookie(sign('abc'))}; ${cookie(sign('other'))}` },
    ],
    [
      'the bearer token before the cookie',
      {
        authorization: `Bearer ${sign('abc')}`,
        cookie: cookie(sign('other')),
      },
    ],
    [
      'the cookie when the bearer token is not ours',
      {
        authorization: `Bearer ${sign('other', 'x'.repeat(32))}`,
        cookie: cookie(sign('abc')),
      },
    ],
    [
      'the cookie beside another kind of Authorization',
      { authorization: 'Basic abc', cookie: cookie(sign('abc')) },
    ],
  ])('looks up the session of %s', async (_name, headers) => {
    await expect(readSession(headers)).resolves.toMatchObject({
      user: { id: 'user-1' },
    });
    expect(findSession).toHaveBeenCalledExactlyOnceWith('abc');
  });

  it.each([
    ['nothing', {}],
    ['an unsigned token', { authorization: 'Bearer abc' }],
    ['an empty signature', { authorization: 'Bearer abc.' }],
    ['an empty token', { authorization: `Bearer ${sign('')}` }],
    [
      "someone else's signature",
      { authorization: `Bearer ${sign('abc', 'x'.repeat(32))}` },
    ],
    [
      'a signature of another token',
      { authorization: `Bearer abc.${sign('abd').split('.')[1]}` },
    ],
    [
      'a signature without its padding',
      { authorization: `Bearer ${sign('abc').replace(/=$/, '')}` },
    ],
    [
      'a signature as long as ours, in wider characters',
      { authorization: `Bearer abc.${'é'.repeat(44)}` },
    ],
    ['a broken encoding', { authorization: 'Bearer abc.%E0%A4%A' }],
    ['a cookie with another name', { cookie: `x${cookie(sign('abc'))}` }],
    [
      'a cookie without the __Secure- prefix',
      {
        cookie: `better-auth.session_token=${encodeURIComponent(sign('abc'))}`,
      },
    ],
  ])('refuses %s without a lookup', async (_name, headers) => {
    await expect(readSession(headers)).resolves.toBeNull();
    expect(findSession).not.toHaveBeenCalled();
  });

  it('refuses a session that no longer exists', async () => {
    findSession.mockResolvedValue(null);
    await expect(
      readSession({ authorization: `Bearer ${sign('abc')}` }),
    ).resolves.toBeNull();
  });

  it('refuses and deletes an expired session', async () => {
    findSession.mockResolvedValue(found(new Date(Date.now() - 1)));
    await expect(
      readSession({ authorization: `Bearer ${sign('abc')}` }),
    ).resolves.toBeNull();
    expect(deleteSession).toHaveBeenCalledWith('abc');
  });

  it('refuses a session without a readable expiry', async () => {
    findSession.mockResolvedValue(found(new Date('nonsense')));
    await expect(
      readSession({ authorization: `Bearer ${sign('abc')}` }),
    ).resolves.toBeNull();
  });

  it('looks the session up again on every request', async () => {
    const headers = { authorization: `Bearer ${sign('abc')}` };
    await expect(readSession(headers)).resolves.not.toBeNull();
    findSession.mockResolvedValue(null);
    await expect(readSession(headers)).resolves.toBeNull();
  });

  it.each([
    ['Redis', new APIError('SERVICE_UNAVAILABLE')],
    [
      'the database',
      Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    ],
  ])('passes on the error when %s is down', async (_name, error) => {
    findSession.mockRejectedValue(error);
    await expect(
      readSession({ authorization: `Bearer ${sign('abc')}` }),
    ).rejects.toBe(error);
  });

  it("hides any other error, and doesn't log its message", async () => {
    const log = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    findSession.mockRejectedValue(new TypeError('token abc'));
    await expect(
      readSession({ authorization: `Bearer ${sign('abc')}` }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Could not read a session: TypeError',
    );
    log.mockRestore();
  });
});
