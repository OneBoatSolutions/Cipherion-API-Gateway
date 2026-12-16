import { Logger, type LoggerService } from '@nestjs/common';

// NestFactory.create() applies its `logger` option to Nest's one shared
// Logger, not to the app it creates. A helper app built with `logger: false`
// (like the docs-only engine app in src/openapi.ts) would therefore silence
// every `new Logger(...)` in the gateway for good: debug mode, connection
// events, job and mail errors. Build such an app inside this instead: it gets
// a silent logger, and the gateway's own is put back afterwards, even on
// failure. The gateway's lines are muted only while `build` runs, at startup.

const SILENT: LoggerService = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};

// Nest keeps the shared logger in a protected static, with no getter.
const sharedLogger = (): LoggerService | undefined =>
  (Logger as unknown as { staticInstanceRef?: LoggerService })
    .staticInstanceRef;

export async function withQuietNestApp<T>(
  build: (logger: LoggerService) => Promise<T>,
): Promise<T> {
  const previous = sharedLogger();
  try {
    return await build(SILENT);
  } finally {
    Logger.overrideLogger(previous ?? false);
  }
}
