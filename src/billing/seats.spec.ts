import {
  addPeriod,
  countSeatsUsed,
  proratedAmount,
  seatHolders,
} from './seats.js';

const db = vi.hoisted(() => ({
  groupMember: { findMany: vi.fn() },
  groupInvitation: { findMany: vi.fn() },
}));
const auth = vi.hoisted(() => ({ user: { findMany: vi.fn() } }));
vi.mock('../lib/cipseq-prisma.js', () => ({ cipseqPrisma: db }));
vi.mock('../lib/prisma.js', () => ({ prisma: auth }));

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('seats', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.groupMember.findMany.mockResolvedValue([]);
    db.groupInvitation.findMany.mockResolvedValue([]);
    auth.user.findMany.mockResolvedValue([]);
  });

  describe('seatHolders', () => {
    it('counts the admin even with no groups', async () => {
      await expect(countSeatsUsed(db as never, 'admin')).resolves.toBe(1);
      expect(auth.user.findMany).not.toHaveBeenCalled();
    });

    it('counts each person once, in live groups of live projects', async () => {
      db.groupMember.findMany.mockResolvedValue([
        { userId: 'admin' },
        { userId: 'ada' },
        { userId: 'bob' },
      ]);
      db.groupInvitation.findMany.mockResolvedValue([
        { inviteeEmail: 'bob@corp.test' },
        { inviteeEmail: 'new@corp.test' },
      ]);
      auth.user.findMany.mockResolvedValue([
        { id: 'bob', email: 'Bob@Corp.test' },
      ]);

      const holders = await seatHolders(db as never, 'admin');

      expect([...holders].sort()).toEqual([
        'e:new@corp.test',
        'u:ada',
        'u:admin',
        'u:bob',
      ]);
      const liveGroup = {
        archivedAt: null,
        project: { adminUserId: 'admin', archivedAt: null },
      };
      expect(db.groupMember.findMany).toHaveBeenCalledWith({
        where: { group: liveGroup },
        select: { userId: true },
        distinct: ['userId'],
      });
      expect(db.groupInvitation.findMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['PENDING_APPROVAL', 'PENDING_ACCEPTANCE'] },
          group: liveGroup,
        },
        select: { inviteeEmail: true },
        distinct: ['inviteeEmail'],
      });
    });
  });

  describe('addPeriod', () => {
    it('adds a calendar month or year in UTC', () => {
      expect(addPeriod(day('2027-01-15'), 'MONTHLY')).toEqual(
        day('2027-02-15'),
      );
      expect(addPeriod(day('2027-12-15'), 'MONTHLY')).toEqual(
        day('2028-01-15'),
      );
      expect(addPeriod(day('2027-03-01'), 'YEARLY')).toEqual(day('2028-03-01'));
    });

    it('clamps to the last day of a shorter month, keeping the time', () => {
      expect(
        addPeriod(new Date('2027-01-31T10:30:00.000Z'), 'MONTHLY'),
      ).toEqual(new Date('2027-02-28T10:30:00.000Z'));
      expect(addPeriod(day('2028-01-31'), 'MONTHLY')).toEqual(
        day('2028-02-29'),
      );
      expect(addPeriod(day('2028-02-29'), 'YEARLY')).toEqual(day('2029-02-28'));
    });
  });

  describe('proratedAmount', () => {
    const start = day('2027-04-01');
    const end = day('2027-05-01'); // 30 days

    it('charges the days left, today included (the day-26 example)', () => {
      // 100 seats × ₹99 × 5/30 days (the 26th to the 30th) = ₹1,650.
      expect(
        proratedAmount(
          9_900n,
          100,
          start,
          end,
          new Date('2027-04-26T09:00:00Z'),
        ),
      ).toBe(165_000n);
    });

    it('charges the whole period on its first day and one day on its last', () => {
      expect(proratedAmount(9_900n, 3, start, end, start)).toBe(29_700n);
      expect(
        proratedAmount(9_900n, 1, start, end, new Date('2027-04-30T23:00:00Z')),
      ).toBe(330n);
    });

    it('rounds to the nearest paisa, half up', () => {
      // 100 paise × 1/30 = 3.33 → 3, and 5 paise × 1/2 = 2.5 → 3.
      expect(
        proratedAmount(100n, 1, start, end, new Date('2027-04-30T12:00:00Z')),
      ).toBe(3n);
      expect(
        proratedAmount(
          5n,
          1,
          day('2027-04-01'),
          day('2027-04-03'),
          day('2027-04-02'),
        ),
      ).toBe(3n);
    });

    it('prorates a yearly period over its days', () => {
      const yearEnd = day('2028-04-01'); // 366 days, with 29 February 2028
      expect(
        proratedAmount(118_800n, 10, start, yearEnd, day('2027-10-01')),
      ).toBe((1_188_000n * 183n) / 366n);
    });

    it('charges nothing once the period is over, or for no seats', () => {
      expect(proratedAmount(9_900n, 5, start, end, end)).toBe(0n);
      expect(proratedAmount(9_900n, 0, start, end, start)).toBe(0n);
    });
  });
});
