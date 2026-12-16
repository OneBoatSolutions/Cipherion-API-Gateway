import { Module } from '@nestjs/common';
import { AdminKeysController } from './admin-keys.controller.js';
import { MasterDebugController } from './master-debug.controller.js';
import { MasterMetricsController } from './master-metrics.controller.js';
import { MasterUsersController } from './master-users.controller.js';

// Routes for master accounts only (src/master/master-accounts.ts), each behind
// @MasterOnly().
@Module({
  controllers: [
    MasterMetricsController,
    AdminKeysController,
    MasterUsersController,
    MasterDebugController,
  ],
})
export class MasterModule {}
