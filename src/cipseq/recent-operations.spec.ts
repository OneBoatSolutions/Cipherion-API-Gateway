import {
  clearRecentOperations,
  countOperations,
  OPERATION_CACHE_MAX,
  recentOperations,
} from './recent-operations.js';

const mocks = vi.hoisted(() => ({ groupBy: vi.fn() }));
vi.mock('../lib/cipseq-prisma.js', () => ({
  cipseqPrisma: { envelopeDelivery: { groupBy: mocks.groupBy } },
}));

const month = new Date('2026-12-01T00:00:00.000Z');
const now = new Date('2026-12-29T10:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);

describe('recent operations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearRecentOperations();
    mocks.groupBy.mockResolvedValue([
      { operation: 'ENCRYPT', _count: { _all: 7 } },
    ]);
  });

  it('counts each operation since the start of the month, zero without rows', async () => {
    await expect(countOperations('user-1', month)).resolves.toEqual({
      ENCRYPT: 7,
      DECRYPT: 0,
    });
    expect(mocks.groupBy).toHaveBeenCalledWith({
      by: ['operation'],
      where: { userId: 'user-1', createdAt: { gte: month } },
      _count: { _all: true },
    });
  });

  it('keeps a count for 30 seconds', async () => {
    await recentOperations('user-1', month, now);
    await recentOperations('user-1', month, later(29_999));
    expect(mocks.groupBy).toHaveBeenCalledTimes(1);

    await recentOperations('user-1', month, later(30_000));
    expect(mocks.groupBy).toHaveBeenCalledTimes(2);
  });

  it('shares one count between requests arriving together', async () => {
    await Promise.all(
      Array.from({ length: 20 }, () => recentOperations('user-1', month, now)),
    );
    expect(mocks.groupBy).toHaveBeenCalledTimes(1);
  });

  it("never gives one user another's count", async () => {
    await recentOperations('user-1', month, now);
    mocks.groupBy.mockResolvedValue([]);
    await expect(recentOperations('user-2', month, now)).resolves.toEqual({
      ENCRYPT: 0,
      DECRYPT: 0,
    });
  });

  it('starts again when the month changes', async () => {
    await recentOperations('user-1', month, now);
    await recentOperations('user-1', new Date('2027-01-01'), later(1));
    expect(mocks.groupBy).toHaveBeenCalledTimes(2);
  });

  it("doesn't keep a failed count", async () => {
    mocks.groupBy.mockRejectedValueOnce(new Error('connection refused'));
    await expect(recentOperations('user-1', month, now)).rejects.toThrow();
    await expect(recentOperations('user-1', month, now)).resolves.toMatchObject(
      { ENCRYPT: 7 },
    );
  });

  it('starts over at the cap, so memory stays bounded', async () => {
    for (let i = 0; i < OPERATION_CACHE_MAX; i += 1) {
      void recentOperations(`user-${i}`, month, now);
    }
    await recentOperations('user-0', month, now);
    expect(mocks.groupBy).toHaveBeenCalledTimes(OPERATION_CACHE_MAX);

    await recentOperations('one-more', month, now);
    await recentOperations('user-0', month, now);
    expect(mocks.groupBy).toHaveBeenCalledTimes(OPERATION_CACHE_MAX + 2);
  });
});
