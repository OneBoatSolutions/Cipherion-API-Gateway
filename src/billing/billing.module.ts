import { Module } from '@nestjs/common';
import {
  BillingController,
  DashboardBillingController,
} from './billing.controller.js';

// Paid tiers and subscriptions through Razorpay. Admin API keys manage the
// tiers in src/admin/admin-billing.controller.ts.
@Module({
  controllers: [BillingController, DashboardBillingController],
})
export class BillingModule {}
