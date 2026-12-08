import { Module } from '@nestjs/common';
import { AdminBillingController } from './admin-billing.controller.js';
import { AdminMetricsController } from './admin-metrics.controller.js';
import { AdminTermsController } from './admin-terms.controller.js';

// Routes for admin API keys (management dashboards with no CipSeQ account),
// each behind @AdminKeyOnly(). Master accounts manage the keys in src/master/.
@Module({
  controllers: [
    AdminMetricsController,
    AdminTermsController,
    AdminBillingController,
  ],
})
export class AdminModule {}
