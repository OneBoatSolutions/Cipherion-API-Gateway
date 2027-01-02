import { FREE_PLAN_OVERRIDE } from './../src/billing/paid-plan.js';
import { mailer } from './../src/lib/mailer.js';
import { RATE_LIMITS } from './../src/lib/rate-limit.js';
import { TERMS_CHECKS } from './../src/terms/terms.js';

// No e2e test sends a real email. Tests that need a link read it from the calls.
vi.spyOn(mailer, 'send').mockImplementation(() => {});

// Most e2e tests create several projects, groups and devices per user, so the
// free plan is lifted here, in memory: the shared database's free plan row is
// never changed. No master is set: the list is loaded from the database only
// by main.ts, so it starts empty. plan-limits.e2e-spec.ts and the usage test
// set their own limits, and tests that need a master use
// useMasterEmailsForTests().
const LIFTED = 1_000_000;
FREE_PLAN_OVERRIDE.limits = {
  projects: LIFTED,
  groupsPerProject: LIFTED,
  peoplePerGroup: LIFTED,
  devices: LIFTED,
  encryptionsPerMonth: LIFTED,
  decryptionsPerMonth: LIFTED,
};

// The suite makes many writes per user, mostly from 127.0.0.1, so the per-user
// and per-IP limits are lifted too. rate-limits.e2e-spec.ts sets them back.
RATE_LIMITS.userWritesPerMinute = 1_000_000;
RATE_LIMITS.ipRequestsPerMinute = 1_000_000;
RATE_LIMITS.adminKeyRequestsPerMinute = 1_000_000;
RATE_LIMITS.metricsRangesPerMinute = 1_000_000;

// A published version of the terms would block the users every other file
// signs up. terms.e2e-spec.ts turns the checks back on in its own process.
TERMS_CHECKS.enabled = false;
