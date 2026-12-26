import { Controller, Get, Logger } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';
import { Public } from './../src/auth/decorators/public.decorator.js';
import { POOL_TIMEOUT_MESSAGE } from './../src/lib/database-pool.js';
import { resetUnavailableLog } from './../src/lib/database-unavailable.filter.js';

// Routes that fail the way a full pool or an unreachable database makes a
// real route fail, mounted on the real app setup (configureApp), so the
// filter's registration is tested, not only the filter.
@Public()
@Controller('e2e-database-unavailable')
class FailingController {
  @Get('pool-full')
  poolFull(): never {
    // What Prisma throws: pg-pool's error, with Prisma's clientVersion added.
    throw Object.assign(new Error(POOL_TIMEOUT_MESSAGE), {
      clientVersion: '7',
    });
  }

  @Get('refused')
  refused(): never {
    throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
  }

  @Get('other')
  other(): never {
    throw new Error('something else');
  }
}

describe('A full pool or an unreachable database (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [FailingController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => resetUnavailableLog());

  it('answers 503 with Retry-After, logging one line without a stack trace', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const error = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    try {
      for (const path of ['pool-full', 'pool-full', 'refused']) {
        const response = await app.inject({
          method: 'GET',
          url: `/api/v1/e2e-database-unavailable/${path}`,
        });
        expect(response.statusCode).toBe(503);
        expect(response.headers['retry-after']).toBe('2');
        expect(response.json()).toEqual({
          statusCode: 503,
          message: 'Unavailable. Please try again shortly.',
        });
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(POOL_TIMEOUT_MESSAGE);
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('leaves any other error to Nest: 500, logged as before', async () => {
    const error = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/e2e-database-unavailable/other',
      });
      expect(response.statusCode).toBe(500);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('still answers HTTP errors as they are', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/e2e-database-unavailable/missing',
    });
    expect(response.statusCode).toBe(404);
  });
});
