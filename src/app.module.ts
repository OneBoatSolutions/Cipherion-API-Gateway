import {
  BeforeApplicationShutdown,
  Module,
  OnApplicationShutdown,
} from '@nestjs/common';
import { createObserveModule } from '@nestjs/observe';
import { AdminModule } from './admin/admin.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module.js';
import { BillingModule } from './billing/billing.module.js';
import { CipSeqModule } from './cipseq/cipseq.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { HealthModule } from './health/health.module.js';
import { envFilePath } from './config/env.js';
import { envSchema } from './config/env.schema.js';
import { closeEngineApp } from './engine/engine-app.js';
import { cipseqPrisma } from './lib/cipseq-prisma.js';
import { stopConnectionEvents } from './lib/connection-events.js';
import { stopDatabaseWatches } from './lib/database-watch.js';
import { closeSystemEvents } from './lib/system-events.js';
import { closeKms } from './lib/kms.js';
import { mailer } from './lib/mailer.js';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { closeRequestStats } from './lib/request-stats.js';
import { MasterModule } from './master/master.module.js';
import { TermsModule } from './terms/terms.module.js';
import { WorkspaceModule } from './workspace/workspace.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com,
    // then run `npx @nestjs/observe link` to write your key pair into .env.

    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath,
      validationSchema: envSchema,
    }),

    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: 'Cipherion-API_Gateway',
    }),

    AuthModule,
    HealthModule,
    DashboardModule,
    CipSeqModule,
    WorkspaceModule,
    TermsModule,
    BillingModule,
    MasterModule,
    AdminModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule
  implements BeforeApplicationShutdown, OnApplicationShutdown
{
  // Nest runs this first, so engine requests in flight finish before the shared
  // clients below close.
  async beforeApplicationShutdown(): Promise<void> {
    await closeEngineApp();
  }

  // The shared clients live for the whole process, so close them with the app.
  async onApplicationShutdown(): Promise<void> {
    // Stop reporting first, so closing the connections isn't logged or
    // recorded as an outage, then write any system events still queued.
    stopConnectionEvents();
    stopDatabaseWatches();
    await closeSystemEvents();
    // Both listeners have stopped, so these are the last counts.
    await closeRequestStats();
    await Promise.allSettled([
      redis.quit(),
      prisma.$disconnect(),
      cipseqPrisma.$disconnect(),
      Promise.resolve().then(closeKms),
      Promise.resolve().then(mailer.close),
    ]);
  }
}
