import { OPEN_INVITATION_STATUSES } from '../cipseq/invitations.dto.js';
import type { BillingPeriod } from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';

// Seats of a company tier, and the arithmetic of paying for them. A seat is one
// person in any live group of the company admin's live projects: the admin,
// each member, and each open invitation's address that isn't already a member.
// One person in five groups takes one seat.

const DAY_MS = 86_400_000;

type SeatClient = Pick<typeof cipseqPrisma, 'groupMember' | 'groupInvitation'>;

// Who holds a seat, as `u:<userId>` or, for an invitation to an address with no
// account yet, `e:<email>`.
export async function seatHolders(
  client: SeatClient,
  adminUserId: string,
): Promise<Set<string>> {
  const liveGroup = {
    archivedAt: null,
    project: { adminUserId, archivedAt: null },
  };
  const [members, invitations] = await Promise.all([
    client.groupMember.findMany({
      where: { group: liveGroup },
      select: { userId: true },
      distinct: ['userId'],
    }),
    client.groupInvitation.findMany({
      where: {
        status: { in: [...OPEN_INVITATION_STATUSES] },
        group: liveGroup,
      },
      select: { inviteeEmail: true },
      distinct: ['inviteeEmail'],
    }),
  ]);
  const holders = new Set([
    `u:${adminUserId}`,
    ...members.map(({ userId }) => `u:${userId}`),
  ]);
  const emails = invitations.map(({ inviteeEmail }) => inviteeEmail);
  if (emails.length > 0) {
    const accounts = await prisma.user.findMany({
      where: { email: { in: emails } },
      select: { id: true, email: true },
    });
    const idOf = new Map(
      accounts.map(({ id, email }) => [email.toLowerCase(), id]),
    );
    for (const email of emails) {
      const id = idOf.get(email);
      holders.add(id ? `u:${id}` : `e:${email}`);
    }
  }
  return holders;
}

export async function countSeatsUsed(
  client: SeatClient,
  adminUserId: string,
): Promise<number> {
  return (await seatHolders(client, adminUserId)).size;
}

// The same moment one period later, in UTC. A day the month doesn't have
// becomes its last day (31 January + 1 month = 28 or 29 February).
export function addPeriod(start: Date, period: BillingPeriod): Date {
  const year = start.getUTCFullYear() + (period === 'YEARLY' ? 1 : 0);
  const month = start.getUTCMonth() + (period === 'MONTHLY' ? 1 : 0);
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(start.getUTCDate(), lastDay),
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
    ),
  );
}

// What added seats cost for the rest of the period: the price per seat, times
// the seats, times the days left (today counts as a whole day) out of the days
// in the period, rounded to the nearest paisa (half up).
export function proratedAmount(
  pricePerSeatMinor: bigint,
  addedSeats: number,
  periodStart: Date,
  periodEnd: Date,
  now: Date,
): bigint {
  const total = Math.max(
    1,
    Math.round((periodEnd.getTime() - periodStart.getTime()) / DAY_MS),
  );
  const left = Math.min(
    total,
    Math.max(0, Math.ceil((periodEnd.getTime() - now.getTime()) / DAY_MS)),
  );
  if (left === 0 || addedSeats <= 0) {
    return 0n;
  }
  const numerator = pricePerSeatMinor * BigInt(addedSeats) * BigInt(left);
  const denominator = BigInt(total);
  return (numerator * 2n + denominator) / (2n * denominator);
}
