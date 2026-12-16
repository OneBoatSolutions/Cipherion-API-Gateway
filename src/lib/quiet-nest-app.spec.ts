import { ConsoleLogger, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { withQuietNestApp } from './quiet-nest-app.js';

@Module({})
class EmptyModule {}

describe('withQuietNestApp', () => {
  const shared = () =>
    (Logger as unknown as { staticInstanceRef?: unknown }).staticInstanceRef;
  let original: unknown;

  beforeEach(() => {
    original = shared();
  });
  afterEach(() => {
    Logger.overrideLogger(original as ConsoleLogger);
    vi.restoreAllMocks();
  });

  it('keeps the gateway logging after a helper app is built with the silent logger', async () => {
    const printed = vi
      .spyOn(ConsoleLogger.prototype, 'log')
      .mockImplementation(() => undefined);

    const result = await withQuietNestApp(async (logger) => {
      const app = await NestFactory.createApplicationContext(EmptyModule, {
        logger,
        abortOnError: false,
      });
      await app.close();
      return 'built';
    });

    expect(result).toBe('built');
    expect(shared()).toBe(original);
    expect(Logger.isLevelEnabled('log')).toBe(true);
    new Logger('Debug').log('MAIN GET /api/v1/health 200 1ms anonymous');
    expect(printed).toHaveBeenCalledWith(
      'MAIN GET /api/v1/health 200 1ms anonymous',
      'Debug',
    );
  });

  it('puts the logger back when building fails', async () => {
    await expect(
      withQuietNestApp(async () => {
        Logger.overrideLogger(false);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(shared()).toBe(original);
    expect(Logger.isLevelEnabled('log')).toBe(true);
  });

  it('shows why: `logger: false` on any Nest app silences every Logger', async () => {
    const app = await NestFactory.createApplicationContext(EmptyModule, {
      logger: false,
      abortOnError: false,
    });
    await app.close();
    expect(Logger.isLevelEnabled('log')).toBe(false);
  });
});
