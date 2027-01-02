// The free plan's first limits. The free plan is a billingPlan row (code
// `free`), edited from the admin dashboard; these only fill it the first time
// the gateway starts without one (ensureFreePlan() in src/billing/paid-plan.ts).
// Each can be set in the environment; these are the defaults. Kept free of
// imports so the Joi schema can use them too.
export const FREE_PLAN_DEFAULTS = {
  FREE_PLAN_MAX_PROJECTS: 1,
  FREE_PLAN_MAX_GROUPS_PER_PROJECT: 2,
  FREE_PLAN_MAX_PEOPLE_PER_GROUP: 3,
  FREE_PLAN_MAX_DEVICES: 1,
  FREE_PLAN_MAX_ENCRYPTIONS_PER_MONTH: 500,
  FREE_PLAN_MAX_DECRYPTIONS_PER_MONTH: 500,
} as const;

export type FreePlanVariable = keyof typeof FREE_PLAN_DEFAULTS;

// Read from the environment when called (ConfigModule doesn't write Joi's
// defaults back to process.env). Joi has already rejected anything that isn't
// a whole number. Keyed like billingPlan's columns.
export function freePlanSeedLimits() {
  const read = (variable: FreePlanVariable): number => {
    const value = process.env[variable];
    return value === undefined || value === ''
      ? FREE_PLAN_DEFAULTS[variable]
      : Number(value);
  };
  return {
    maxProjects: read('FREE_PLAN_MAX_PROJECTS'),
    maxGroupsPerProject: read('FREE_PLAN_MAX_GROUPS_PER_PROJECT'),
    maxPeoplePerGroup: read('FREE_PLAN_MAX_PEOPLE_PER_GROUP'),
    maxDevices: read('FREE_PLAN_MAX_DEVICES'),
    maxEncryptionsPerMonth: read('FREE_PLAN_MAX_ENCRYPTIONS_PER_MONTH'),
    maxDecryptionsPerMonth: read('FREE_PLAN_MAX_DECRYPTIONS_PER_MONTH'),
  };
}
