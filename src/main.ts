import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule, ObserveInstrument } from './app.module.js';
import { configureApp } from './app.setup.js';
import { watchCertificateExpiry } from './engine/certificate-expiry.js';
import { engineEnabled, startEngineApp } from './engine/engine-app.js';
import { engineTlsOptions } from './engine/engine-tls.js';
import { startConnectionEvents } from './lib/connection-events.js';
import { mailer } from './lib/mailer.js';
import { scheduleInvoiceRenewals } from './billing/company-billing.js';
import { ensureFreePlan } from './billing/paid-plan.js';
import { startRateLimitSwitch } from './admin/rate-limit-switch.js';
import { startDebugMode } from './master/debug-mode.js';
import { startMasterAccounts } from './master/master-accounts.js';
import { scheduleReconciliation } from './billing/reconcile.js';
import { scheduleMasterMetricsRefresh } from './master/master-metrics-snapshot.js';
import { checkDependenciesOnStartup } from './lib/startup-checks.js';
import { setupOpenApi } from './openapi.js';

async function bootstrap() {
  // Exits with 10–13 if a database, Redis or the KMS is unreachable.
  await checkDependenciesOnStartup();
  // From here on, an outage is logged once each way and recorded.
  startConnectionEvents();
  // Never waited for: the gateway starts without SMTP and reports it.
  mailer.startWatch();
  // Filled from MASTER_EMAILS and FREE_PLAN_MAX_* the first time only; after
  // that both are managed from the admin dashboard.
  await startMasterAccounts();
  await ensureFreePlan();
  // Off until a master account turns it on; never stops the gateway.
  await startDebugMode();
  // Lifted only on a staging server that allows it; never stops the gateway.
  await startRateLimitSwitch();

  // Created first, because AppModule is what validates the environment.
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    {
      instrument: ObserveInstrument,
      // The billing webhook checks Razorpay's signature over the exact bytes.
      rawBody: true,
    },
  );

  configureApp(app);
  await setupOpenApi(app);

  // Before either port opens, so a wrong key or pin never serves anything.
  const engineTls = engineEnabled() ? engineTlsOptions() : undefined;

  const port = Number(process.env.PORT ?? 3000);

  await app.listen(port, '0.0.0.0');

  console.log(`Application is running on port ${port}`);

  if (engineTls) {
    await startEngineApp(engineTls);
  }
  watchCertificateExpiry();
  // Now if the stored snapshot is old, then at 00:00, 06:00, 12:00 and 18:00 UTC.
  scheduleMasterMetricsRefresh();
  scheduleInvoiceRenewals();
  scheduleReconciliation();
}

await bootstrap();
