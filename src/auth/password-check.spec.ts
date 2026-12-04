const { findCredentialAccount, verify, redisGet, countInWindow } = vi.hoisted(
  () => ({
    findCredentialAccount: vi.fn(),
    verify: vi.fn(),
    redisGet: vi.fn(),
    countInWindow: vi.fn(),
  }),
);
vi.mock('../auth.js', () => ({
  auth: {
    $context: Promise.resolve({
      internalAdapter: { findCredentialAccount },
      password: { verify },
    }),
  },
}));
vi.mock('../lib/redis.js', () => ({ redis: { get: () => redisGet() } }));
vi.mock('../lib/rate-limit.js', () => ({
  countInWindow: (...args: unknown[]) => countInWindow(...args),
  TOO_MANY_REQUESTS_MESSAGE: 'Too many requests.',
}));

import {
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  confirmPassword,
  WRONG_PASSWORD_WINDOW_SECONDS,
  WRONG_PASSWORDS_ALLOWED,
} from './password-check.js';

describe('confirmPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisGet.mockResolvedValue(null);
    findCredentialAccount.mockResolvedValue({ password: 'hash' });
  });

  it('passes with the right password, counting nothing', async () => {
    verify.mockResolvedValue(true);
    await expect(confirmPassword('user-1', 'right')).resolves.toBeUndefined();
    expect(verify).toHaveBeenCalledWith({ hash: 'hash', password: 'right' });
    expect(countInWindow).not.toHaveBeenCalled();
  });

  it('answers 403 to a wrong password, and counts it', async () => {
    verify.mockResolvedValue(false);
    await expect(confirmPassword('user-1', 'wrong')).rejects.toThrow(
      ForbiddenException,
    );
    expect(countInWindow).toHaveBeenCalledWith(
      'password-check:wrong:user-1',
      WRONG_PASSWORD_WINDOW_SECONDS,
    );
  });

  it('answers 429 after too many wrong passwords, without checking', async () => {
    redisGet.mockResolvedValue(String(WRONG_PASSWORDS_ALLOWED));
    const error = await confirmPassword('user-1', 'right').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect(verify).not.toHaveBeenCalled();
  });

  it('answers 403 to an account with no password', async () => {
    findCredentialAccount.mockResolvedValue(null);
    await expect(confirmPassword('user-1', 'any')).rejects.toThrow(
      'no password',
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it('answers 503 while Redis is down', async () => {
    redisGet.mockRejectedValue(new Error('down'));
    await expect(confirmPassword('user-1', 'any')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });
});
