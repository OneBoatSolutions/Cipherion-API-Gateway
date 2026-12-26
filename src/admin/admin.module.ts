import { Module } from '@nestjs/common';
import { AdminBillingController } from './admin-billing.controller.js';
import { AdminDebugController } from './admin-debug.controller.js';
import { AdminRateLimitsController } from './admin-rate-limits.controller.js';
import { AdminMastersController } from './admin-masters.controller.js';
import { AdminMetricsController } from './admin-metrics.controller.js';
import { AdminTermsController } from './admin-terms.controller.js';
import { AdminUsersController } from './admin-users.controller.js';

// Routes for admin API keys (management dashboards with no CipSeQ account),
// each behind @AdminKeyOnly(). Master accounts manage the keys in src/master/.
@Module({
  controllers: [
    AdminMetricsController,
    AdminTermsController,
    AdminBillingController,
    AdminMastersController,
    AdminUsersController,
    AdminDebugController,
    AdminRateLimitsController,
  ],
})
export class AdminModule {}
