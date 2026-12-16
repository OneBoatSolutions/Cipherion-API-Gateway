import {
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { debugModeEmail } from '../auth/emails.js';
import { auditEvent } from '../cipseq/audit.js';
import {
  type DebugWindow,
  debugOn,
  debugWindow,
  setDebugWindow,
} from '../lib/debug-requests.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { adminKeyOwner, findMasterAccounts } from './admin-keys.js';

// The debug-mode switch (src/lib/debug-requests.ts prints the requests). It
// always turns itself off: Redis holds it with a TTL, so every gateway
// instance sees the same switch, and each instance also stops printing at
// `until` on its own, even while Redis is unreachable. Instances read it every
// REFRESH_MS; the one that changes it, at once. Turning it on or off is
// audited and emailed to every master account; running out isn't.

export const DEBUG_KEY = 'gateway:debug-mode';
export const DEFAULT_DEBUG_MINUTES = 15;
export const MAX_DEBUG_MINUTES = 60;
export const REFRESH_MS = 5000;

const logger = new Logger('DebugMode');

let timer: NodeJS.Timeout | null = null;

export interface DebugModeState {
  enabled: boolean;
  until: Date | null;
  enabledByUserId: string | null;
  enabledWithKeyId: string | null;
}

export type DebugActor =
  { kind: 'master'; userId: string } | { kind: 'key'; keyId: string };

export function debugModeState(now = Date.now()): DebugModeState {
  const window = debugWindow();
  if (!window || !debugOn(now)) {
    return {
      enabled: false,
      until: null,
      enabledByUserId: null,
      enabledWithKeyId: null,
    };
  }
  return {
    enabled: true,
    until: new Date(window.until),
    enabledByUserId: window.enabledByUserId,
    enabledWithKeyId: window.keyId ?? null,
  };
}

const parse = (raw: string | null): DebugWindow | null => {
  if (!raw) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Partial<DebugWindow>;
    if (
      typeof value.until !== 'number' ||
      typeof value.enabledByUserId !== 'string'
    ) {
      return null;
    }
    return {
      until: value.until,
      enabledByUserId: value.enabledByUserId,
      ...(typeof value.keyId === 'string' ? { keyId: value.keyId } : {}),
    };
  } catch {
    return null;
  }
};

// Says once on this terminal when printing starts and stops, whoever changed it.
function apply(window: DebugWindow | null, now = Date.now()): void {
  const wasOn = debugOn(now);
  setDebugWindow(window && window.until > now ? window : null);
  const isOn = debugOn(now);
  if (!wasOn && isOn) {
    logger.warn(
      `Debug mode is on until ${new Date(window!.until).toISOString()}: every request is printed`,
    );
  } else if (wasOn && !isOn) {
    logger.log('Debug mode is off');
  }
}

export async function loadDebugMode(): Promise<void> {
  apply(parse(await redis.get(DEBUG_KEY)));
}

const refresh = () =>
  loadDebugMode().catch((error: unknown) => {
    // The last state stays, and still ends at its `until`.
    apply(debugWindow());
    logger.warn(
      `Could not read debug mode: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });

// From src/main.ts. Never stops the gateway: debug mode is off until it reads.
export async function startDebugMode(): Promise<void> {
  await refresh();
  timer ??= setInterval(() => void refresh(), REFRESH_MS);
  timer.unref();
}

export function stopDebugMode(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

const redisDown = () =>
  new ServiceUnavailableException(
    'Debug mode could not be changed: Redis is unreachable',
  );

export async function setDebugMode(
  actor: DebugActor,
  enabled: boolean,
  minutes = DEFAULT_DEBUG_MINUTES,
): Promise<DebugModeState> {
  const key =
    actor.kind === 'key' ? await adminKeyOwner(actor.keyId) : undefined;
  if (key === null) {
    // The guard has just checked the key, so it exists.
    throw new NotFoundException();
  }
  const userId = actor.kind === 'master' ? actor.userId : key!.createdByUserId;
  const keyId = actor.kind === 'key' ? actor.keyId : undefined;
  const now = Date.now();

  if (enabled) {
    const window: DebugWindow = {
      until: now + minutes * 60_000,
      enabledByUserId: userId,
      ...(keyId ? { keyId } : {}),
    };
    try {
      await redis.set(
        DEBUG_KEY,
        JSON.stringify(window),
        'PX',
        minutes * 60_000,
      );
    } catch {
      throw redisDown();
    }
    apply(window, now);
  } else {
    let deleted: number;
    try {
      deleted = await redis.del(DEBUG_KEY);
    } catch {
      throw redisDown();
    }
    apply(null, now);
    if (deleted === 0) {
      // Already off: nothing to record.
      return debugModeState(now);
    }
  }

  const state = debugModeState(now);
  await auditEvent(userId, enabled ? 'debug.enabled' : 'debug.disabled', null, {
    until: state.until?.toISOString() ?? null,
    ...(keyId ? { keyId, keyName: key!.name } : {}),
  }).catch((error: unknown) => {
    logger.error(
      `Could not audit a debug mode change by user ${userId}: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
  logger.log(
    `Debug mode was turned ${enabled ? 'on' : 'off'} by user ${userId}${keyId ? ` with admin key ${keyId}` : ''}`,
  );
  notify(enabled, userId, key?.name ?? null, state.until, new Date(now));
  return state;
}

// Not awaited.
function notify(
  enabled: boolean,
  actorUserId: string,
  keyName: string | null,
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
        debugModeEmail(master, {
          action: enabled ? 'enabled' : 'disabled',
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
      `Could not email the master accounts about debug mode: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}
