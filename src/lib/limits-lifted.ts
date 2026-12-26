// Every rate limit can be lifted for a while, for flood testing on a staging
// server (PUT /admin/rate-limits, src/admin/rate-limit-switch.ts). Only a
// server whose environment says RATE_LIMIT_BYPASS_ALLOWED=true can do it, so
// production never does, whoever holds an admin key. Each limit asks
// limitsLifted() first. No imports: the limits load this file.

export interface LiftWindow {
  // Epoch milliseconds.
  until: number;
  // The master account that created the admin API key used.
  liftedByUserId: string;
  keyId: string;
}

let current: LiftWindow | null = null;

// Read directly: ConfigModule doesn't write Joi's defaults back to process.env.
export const rateLimitBypassAllowed = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.RATE_LIMIT_BYPASS_ALLOWED?.toLowerCase() === 'true';

export const liftWindow = (): LiftWindow | null => current;

export function setLiftWindow(window: LiftWindow | null): void {
  current = window;
}

// Checked again here, so a window from a shared Redis never lifts the limits
// on a server that doesn't allow it.
export const limitsLifted = (now = Date.now()): boolean =>
  current !== null && current.until > now && rateLimitBypassAllowed();
