import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule, ObserveInstrument } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { setupOpenApi } from './../src/openapi.js';

// The app built as src/main.ts builds it, API docs included (they're built
// outside production only). Building the docs creates a second Nest app, and
// a `logger` option there applies to the whole gateway: `logger: false` once
// silenced every Logger after startup, debug mode included
// (src/lib/quiet-nest-app.ts).
describe('Startup logging (e2e)', () => {
  it('keeps the gateway logging after the API docs are built', async () => {
    const app = await NestFactory.create<NestFastifyApplication>(
      AppModule,
      new FastifyAdapter(),
      { instrument: ObserveInstrument, rawBody: true },
    );
    try {
      configureApp(app);
      await setupOpenApi(app);
      expect(Logger.isLevelEnabled('log')).toBe(true);
      expect(Logger.isLevelEnabled('warn')).toBe(true);
    } finally {
      await app.close();
    }
  }, 30_000);
});
