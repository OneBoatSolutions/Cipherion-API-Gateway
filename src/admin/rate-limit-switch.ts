import {
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { rateLimitsEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import {
  type LiftWindow,
  liftWindow,
  limitsLifted,
  rateLimitBypassAllowed,
  setLiftWindow,
} from '../lib/limits-lifted.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { adminKeyOwner, findMasterAccounts } from '../master/admin-keys.js';

// The switch that lifts every rate limit for flood testing
// (src/lib/limits-lifted.ts says what it covers). Like debug mode, it always
// ends: Redis holds it with a TTL, every instance reads it every REFRESH_MS,
// and each instance restores the limits at `until` on its own. It works only
// where RATE_LIMIT_BYPASS_ALLOWED=true (a staging server), never in
// production. Lifting and restoring are audited and emailed to every master
// account; running out isn't.

export const LIFT_KEY = 'gateway:rate-limits-lifted';
export const DEFAULT_LIFT_MINUTES = 15;
export const MAX_LIFT_MINUTES = 60;
export const REFRESH_MS = 5000;

const logger = new Logger('RateLimits');

let timer: NodeJS.Timeout | null = null;

export interface RateLimitSwitchState {
  allowed: boolean;
  lifted: boolean;
  until: Date | null;
  liftedByUserId: string | null;
  liftedWithKeyId: string | null;
}

export function rateLimitSwitchState(now = Date.now()): RateLimitSwitchState {
  const window = liftWindow();
  const allowed = rateLimitBypassAllowed();
  if (!window || !limitsLifted(now)) {
    return {
      allowed,
      lifted: false,
      until: null,
      liftedByUserId: null,
      liftedWithKeyId: null,
    };
  }
  return {
    allowed,
    lifted: true,
    until: new Date(window.until),
    liftedByUserId: window.liftedByUserId,
    liftedWithKeyId: window.keyId,
  };
}

const parse = (raw: string | null): LiftWindow | null => {
  if (!raw) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Partial<LiftWindow>;
    if (
      typeof value.until !== 'number' ||
      typeof value.liftedByUserId !== 'string' ||
      typeof value.keyId !== 'string'
    ) {
      return null;
    }
    return {
      until: value.until,
      liftedByUserId: value.liftedByUserId,
      keyId: value.keyId,
    };
  } catch {
    return null;
  }
};

// Says once on this terminal when the limits are lifted and restored.
function apply(window: LiftWindow | null, now = Date.now()): void {
  const wasLifted = limitsLifted(now);
  setLiftWindow(window && window.until > now ? window : null);
  const isLifted = limitsLifted(now);
  if (!wasLifted && isLifted) {
    logger.warn(
      `Every rate limit is lifted until ${new Date(window!.until).toISOString()}, for flood testing`,
    );
  } else if (wasLifted && !isLifted) {
    logger.log('Rate limits are back on');
  }
}

export async function loadRateLimitSwitch(): Promise<void> {
  if (!rateLimitBypassAllowed()) {
    // Never read: a shared Redis can't lift the limits here.
    apply(null);
    return;
  }
  apply(parse(await redis.get(LIFT_KEY)));
}

const refresh = () =>
  loadRateLimitSwitch().catch((error: unknown) => {
    // The last state stays, and still ends at its `until`.
    apply(liftWindow());
    logger.warn(
      `Could not read the rate limit switch: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });

// From src/main.ts. Never stops the gateway: the limits are on until it reads.
export async function startRateLimitSwitch(): Promise<void> {
  await refresh();
  timer ??= setInterval(() => void refresh(), REFRESH_MS);
  timer.unref();
}

export function stopRateLimitSwitch(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

const redisDown = () =>
  new ServiceUnavailableException(
    'The rate limits could not be changed: Redis is unreachable',
  );

// Only with an admin API key (PUT /admin/rate-limits), only where allowed.
// Recorded under the master account that created the key.
export async function setRateLimitSwitch(
  keyId: string,
  lifted: boolean,
  minutes = DEFAULT_LIFT_MINUTES,
): Promise<RateLimitSwitchState> {
  if (!rateLimitBypassAllowed()) {
    throw new ForbiddenException(
      'Rate limits cannot be lifted on this server. Only a staging server with RATE_LIMIT_BYPASS_ALLOWED=true allows it.',
    );
  }
  const key = await adminKeyOwner(keyId);
  if (!key) {
    // The guard has just checked the key, so it exists.
    throw new NotFoundException();
  }
  const userId = key.createdByUserId;
  const now = Date.now();
  // A lift while already lifted only moves the end time: it's audited, but
  // the masters aren't emailed again. While lifted, nothing limits how often
  // this route is called, so a script or load test that lifts on every
  // request would otherwise send an email per call.
  let extended = false;

  if (lifted) {
    const window: LiftWindow = {
      until: now + minutes * 60_000,
      liftedByUserId: userId,
      keyId,
    };
    try {
      extended = (await redis.get(LIFT_KEY)) !== null;
      await redis.set(LIFT_KEY, JSON.stringify(window), 'PX', minutes * 60_000);
    } catch {
      throw redisDown();
    }
    apply(window, now);
  } else {
    let deleted: number;
    try {
      deleted = await redis.del(LIFT_KEY);
    } catch {
      throw redisDown();
    }
    apply(null, now);
    if (deleted === 0) {
      // Already on: nothing to record.
      return rateLimitSwitchState(now);
    }
  }

  const state = rateLimitSwitchState(now);
  await auditEvent(
    userId,
    lifted ? 'rate_limits.lifted' : 'rate_limits.restored',
    null,
    { until: state.until?.toISOString() ?? null, keyId, keyName: key.name },
  ).catch((error: unknown) => {
    logger.error(
      `Could not audit a rate limit change by user ${userId}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
  logger.log(
    `Rate limits were ${extended ? 'kept lifted' : lifted ? 'lifted' : 'restored'} by user ${userId} with admin key ${keyId}`,
  );
  if (!extended) {
    notify(lifted, userId, key.name, state.until, new Date(now));
  }
  return state;
}

// Not awaited.
function notify(
  lifted: boolean,
  actorUserId: string,
  keyName: string,
  until: Date | null,
  at: Date,
): void {
  void (async () => {
    const [masters, actor] = await Promise.all([
      findMasterAccounts(),
      prisma.user.findUnique({
        where: { id: actorUserId },
        select: { name: true, email: true },
      }),
    ]);
    for (const master of masters) {
      mailer.send(
        rateLimitsEmail(master, {
          action: lifted ? 'lifted' : 'restored',
          until,
          actorName: actor?.name ?? 'A master account',
          actorEmail: actor?.email ?? null,
          keyName,
          at,
        }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about the rate limits: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}
