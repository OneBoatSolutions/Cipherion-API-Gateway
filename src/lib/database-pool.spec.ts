import {
  databaseUnavailableReason,
  POOL_TIMEOUT_MESSAGE,
  poolLimits,
} from './database-pool.js';

describe('poolLimits', () => {
  it('defaults to 10 connections and a 2-second wait', () => {
    expect(poolLimits('DATABASE_POOL_MAX', {})).toEqual({
      max: 10,
      connectionTimeoutMillis: 2000,
    });
  });

  it('reads each pool its own size and both the same wait', () => {
    const env = {
      DATABASE_POOL_MAX: '25',
      CIPSEQ_DATABASE_POOL_MAX: '40',
      DATABASE_POOL_WAIT_MS: '5000',
    };
    expect(poolLimits('DATABASE_POOL_MAX', env)).toEqual({
      max: 25,
      connectionTimeoutMillis: 5000,
    });
    expect(poolLimits('CIPSEQ_DATABASE_POOL_MAX', env)).toEqual({
      max: 40,
      connectionTimeoutMillis: 5000,
    });
  });

  it.each([
    ['DATABASE_POOL_MAX', '0'],
    ['DATABASE_POOL_MAX', '501'],
    ['DATABASE_POOL_MAX', '2.5'],
    ['DATABASE_POOL_MAX', 'ten'],
    ['DATABASE_POOL_WAIT_MS', '50'],
    ['DATABASE_POOL_WAIT_MS', '60001'],
  ])('refuses %s=%s, naming the variable', (name, value) => {
    expect(() => poolLimits('DATABASE_POOL_MAX', { [name]: value })).toThrow(
      name,
    );
  });
});

describe('databaseUnavailableReason', () => {
  it("recognizes pg-pool's timeout, even wrapped as a cause", () => {
    const timeout = new Error(POOL_TIMEOUT_MESSAGE);
    expect(databaseUnavailableReason(timeout)).toBe(POOL_TIMEOUT_MESSAGE);
    expect(
      databaseUnavailableReason(new Error('wrapped', { cause: timeout })),
    ).toBe(POOL_TIMEOUT_MESSAGE);
  });

  it('recognizes socket, Postgres and Prisma connection codes', () => {
    const coded = (code: string) => Object.assign(new Error('x'), { code });
    expect(databaseUnavailableReason(coded('ECONNREFUSED'))).toBe(
      'ECONNREFUSED',
    );
    expect(databaseUnavailableReason(coded('57P01'))).toBe('Postgres 57P01');
    expect(databaseUnavailableReason(coded('P2024'))).toBe('P2024');
    expect(
      databaseUnavailableReason(
        new Error('Connection terminated unexpectedly'),
      ),
    ).toBe('Connection terminated');
  });

  it('ignores every other error, and never returns its message', () => {
    const unique = Object.assign(
      new Error('Unique constraint failed on user@example.test'),
      { code: 'P2002' },
    );
    expect(databaseUnavailableReason(unique)).toBeNull();
    expect(databaseUnavailableReason(new Error('boom'))).toBeNull();
    expect(databaseUnavailableReason(undefined)).toBeNull();
    expect(databaseUnavailableReason('text')).toBeNull();
  });
});
