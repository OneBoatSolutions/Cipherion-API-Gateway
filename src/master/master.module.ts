import { Module } from '@nestjs/common';
import { MasterMetricsController } from './master-metrics.controller.js';

// The one web route for master accounts (src/master/master-accounts.ts):
// GET /master/metrics, behind @MasterOnly(), which answers 404 to everyone
// else. Everything else for managing the platform is on the admin routes
// (src/admin/, admin API key), and admin keys are managed from the server
// with `npm run admin-keys` (src/cli/admin-keys.ts).
@Module({
  controllers: [MasterMetricsController],
})
export class MasterModule {}
