import {
  ExecutionContext,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { APIError } from 'better-auth/api';
import { TermsExempt } from '../terms/terms-exempt.decorator.js';
import { AuthGuard } from './auth.guard.js';
import { Public } from './decorators/public.decorator.js';

const { readSession, assertTermsAccepted } = vi.hoisted(() => ({
  readSession: vi.fn(),
  assertTermsAccepted: vi.fn(),
}));

vi.mock('./read-session.js', () => ({ readSession }));

vi.mock('../auth.js', () => ({
  SESSION_STORE_UNAVAILABLE: 'Session store is unavailable.',
}));

vi.mock('../terms/terms.js', () => ({ assertTermsAccepted }));

@Public()
class PublicController {
  handle() {}
}

class PrivateController {
  handle() {}
}

@TermsExempt()
class TermsExemptController {
  handle() {}
}

function contextFor(
  controller:
    | typeof PublicController
    | typeof PrivateController
    | typeof TermsExemptController,
  request: Partial<FastifyRequest>,
): ExecutionContext {
  return {
    getHandler: () => controller.prototype.handle,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('AuthGuard', () => {
  const guard = new AuthGuard(new Reflector());

  beforeEach(() => {
    readSession.mockReset();
    assertTermsAccepted.mockReset();
    assertTermsAccepted.mockResolvedValue(undefined);
  });

  it('allows @Public() routes without looking up a session', async () => {
    const request = { headers: {} };

    await expect(
      guard.canActivate(contextFor(PublicController, request)),
    ).resolves.toBe(true);
    expect(readSession).not.toHaveBeenCalled();
  });

  it('rejects protected routes without a session', async () => {
    readSession.mockResolvedValue(null);

    await expect(
      guard.canActivate(contextFor(PrivateController, { headers: {} })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('answers 503 when the session store is unavailable', async () => {
    readSession.mockRejectedValue(new APIError('SERVICE_UNAVAILABLE'));

    await expect(
      guard.canActivate(contextFor(PrivateController, { headers: {} })),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rethrows other session lookup errors', async () => {
    const error = new Error('database down');
    readSession.mockRejectedValue(error);

    await expect(
      guard.canActivate(contextFor(PrivateController, { headers: {} })),
    ).rejects.toBe(error);
  });

  it('attaches the user and session when the session is valid', async () => {
    const user = { id: 'user-1', email: 'jane@example.com' };
    const session = { id: 'session-1', userId: 'user-1' };
    readSession.mockResolvedValue({ user, session });
    const request: Partial<FastifyRequest> = {
      headers: { cookie: 'better-auth.session_token=abc' },
    };

    await expect(
      guard.canActivate(contextFor(PrivateController, request)),
    ).resolves.toBe(true);
    expect(request.user).toBe(user);
    expect(request.session).toBe(session);

    expect(readSession).toHaveBeenCalledWith(request.headers);
    expect(assertTermsAccepted).toHaveBeenCalledWith(user);
  });

  it('refuses a signed-in user whose terms are overdue', async () => {
    readSession.mockResolvedValue({ user: { id: 'user-1' }, session: {} });
    const refusal = new ForbiddenException({ code: 'TERMS_NOT_ACCEPTED' });
    assertTermsAccepted.mockRejectedValue(refusal);

    await expect(
      guard.canActivate(contextFor(PrivateController, { headers: {} })),
    ).rejects.toBe(refusal);
  });

  it('skips the terms check on @TermsExempt() routes', async () => {
    readSession.mockResolvedValue({ user: { id: 'user-1' }, session: {} });

    await expect(
      guard.canActivate(contextFor(TermsExemptController, { headers: {} })),
    ).resolves.toBe(true);
    expect(assertTermsAccepted).not.toHaveBeenCalled();
  });

  it('never checks the terms on @Public() routes', async () => {
    await guard.canActivate(contextFor(PublicController, { headers: {} }));
    expect(assertTermsAccepted).not.toHaveBeenCalled();
  });
});
