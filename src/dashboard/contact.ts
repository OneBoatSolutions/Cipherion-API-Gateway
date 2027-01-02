import { Logger } from '@nestjs/common';
import { auditEvent } from '../cipseq/audit.js';
import { prisma } from '../lib/prisma.js';

// The user's phone number, in the auth database's userContact table. The free
// plan doesn't need one; billing requires it before saving billing details or
// subscribing, because the payment provider asks for it. Never logged, and
// never written to the audit trail (only that it was set or removed). The format
// rule is in phone-number.ts.

const logger = new Logger('Contact');

export async function loadPhoneNumber(userId: string): Promise<string | null> {
  const row = await prisma.userContact.findUnique({
    where: { userId },
    select: { phoneNumber: true },
  });
  return row?.phoneNumber ?? null;
}

// null removes it. Sending the number already stored changes nothing and
// writes no audit row.
export async function setPhoneNumber(
  userId: string,
  phoneNumber: string | null,
): Promise<void> {
  if (phoneNumber === null) {
    const { count } = await prisma.userContact.deleteMany({
      where: { userId },
    });
    if (count > 0) {
      await audit(userId, 'account.phone_removed');
    }
    return;
  }
  const current = await loadPhoneNumber(userId);
  if (current === phoneNumber) {
    return;
  }
  await prisma.userContact.upsert({
    where: { userId },
    create: { userId, phoneNumber },
    update: { phoneNumber },
  });
  await audit(userId, 'account.phone_set');
}

// The change is already committed in the auth database and the audit trail is in
// the CipSeq database, so, as for the account type, a failed audit write is
// logged and doesn't fail the request.
async function audit(
  userId: string,
  action: 'account.phone_set' | 'account.phone_removed',
): Promise<void> {
  try {
    await auditEvent(userId, action, null);
  } catch {
    logger.error(`Audit row not written for user ${userId}: ${action}`);
  }
}
