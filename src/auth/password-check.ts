import {
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { auth } from '../auth.js';
import { limitsLifted } from '../lib/limits-lifted.js';
import { countInWindow, TOO_MANY_REQUESTS_MESSAGE } from '../lib/rate-limit.js';
import { redis } from '../lib/redis.js';

// For actions that need the password again on top of the session, so a stolen
// session cookie alone can't do them. Checked through Better Auth's own
// adapter and hasher, like its /verify-password. Never log the password.

export const WRONG_PASSWORDS_ALLOWED = 5;
export const WRONG_PASSWORD_WINDOW_SECONDS = 15 * 60;

const wrongKey = (userId: string) => `password-check:wrong:${userId}`;

export async function confirmPassword(
  userId: string,
  password: string,
): Promise<void> {
  let wrong: number;
  try {
    wrong = Number((await redis.get(wrongKey(userId))) ?? 0);
  } catch {
    // Without Redis, wrong guesses can't be limited, so none are checked.
    throw new ServiceUnavailableException(
      'Unavailable. Please try again shortly.',
    );
  }
  // Not refused while every rate limit is lifted (staging only).
  if (wrong >= WRONG_PASSWORDS_ALLOWED && !limitsLifted()) {
    throw new HttpException(
      { statusCode: 429, message: TOO_MANY_REQUESTS_MESSAGE },
      429,
    );
  }

  const context = await auth.$context;
  const account = await context.internalAdapter.findCredentialAccount(userId);
  if (!account?.password) {
    throw new ForbiddenException(
      'Your account has no password. Set one first, then try again.',
    );
  }
  const valid = await context.password.verify({
    hash: account.password,
    password,
  });
  if (!valid) {
    try {
      await countInWindow(wrongKey(userId), WRONG_PASSWORD_WINDOW_SECONDS);
    } catch {
      // Refused either way.
    }
    throw new ForbiddenException('Wrong password');
  }
}
