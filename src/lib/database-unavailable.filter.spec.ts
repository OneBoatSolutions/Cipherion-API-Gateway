import { ArgumentsHost, Logger, NotFoundException } from '@nestjs/common';
import { POOL_TIMEOUT_MESSAGE } from './database-pool.js';
import {
  answerDatabaseUnavailable,
  LOG_WINDOW_MS,
  resetUnavailableLog,
  UNAVAILABLE_MESSAGE,
} from './database-unavailable.filter.js';

function fakeHost(type = 'http') {
  const reply = {
    status: vi.fn(),
    header: vi.fn(),
    send: vi.fn(),
  };
  reply.status.mockReturnValue(reply);
  reply.header.mockReturnValue(reply);
  const host = {
    getType: () => type,
    switchToHttp: () => ({ getResponse: () => reply }),
  } as unknown as ArgumentsHost;
  return { host, reply };
}

describe('answerDatabaseUnavailable', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetUnavailableLog();
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
  });

  it('answers 503 with Retry-After for a full pool', () => {
    const { host, reply } = fakeHost();
    expect(
      answerDatabaseUnavailable(new Error(POOL_TIMEOUT_MESSAGE), host),
    ).toBe(true);
    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply.header).toHaveBeenCalledWith('Retry-After', '2');
    expect(reply.send).toHaveBeenCalledWith({
      statusCode: 503,
      message: UNAVAILABLE_MESSAGE,
    });
  });

  it('leaves HTTP errors, other errors and non-HTTP contexts alone', () => {
    const { host, reply } = fakeHost();
    expect(answerDatabaseUnavailable(new NotFoundException(), host)).toBe(
      false,
    );
    expect(answerDatabaseUnavailable(new Error('boom'), host)).toBe(false);
    expect(
      answerDatabaseUnavailable(
        new Error(POOL_TIMEOUT_MESSAGE),
        fakeHost('rpc').host,
      ),
    ).toBe(false);
    expect(reply.status).not.toHaveBeenCalled();
  });

  it('logs one line per window, then says how many more were answered', () => {
    const timeout = () => new Error(POOL_TIMEOUT_MESSAGE);
    for (let i = 0; i < 50; i += 1) {
      answerDatabaseUnavailable(timeout(), fakeHost().host);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(POOL_TIMEOUT_MESSAGE);

    vi.advanceTimersByTime(LOG_WINDOW_MS);
    answerDatabaseUnavailable(timeout(), fakeHost().host);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain(
      '49 more answered 503 since the last line',
    );
  });
});
