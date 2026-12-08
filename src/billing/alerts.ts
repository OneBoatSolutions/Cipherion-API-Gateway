import { Logger, NotFoundException } from '@nestjs/common';
import { billingAlertEmail } from '../auth/emails.js';
import type {
  BillingAlertKind,
  BillingAlertResolution,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { findMasterAccounts } from '../master/admin-keys.js';
import { type Client, customerName, formatInr } from './billing-common.js';

// Something about money a person must look at: a payment the gateway took but
// couldn't serve, a refund that failed, or a chargeback. Raised once per kind
// and subject (inside the transaction that found it), emailed to every master
// account after the commit, and listed until resolved. The gateway never
// refunds by itself.

const logger = new Logger('BillingAlerts');

const LIST_MAX = 200;

export interface AlertInput {
  kind: BillingAlertKind;
  detail: string;
  // The payment for UNSERVED_PAYMENT, the refund for REFUND_FAILED, the
  // dispute for DISPUTE: one alert each.
  subjectId: string;
  userId: string | null;
  subscriptionId?: string | null;
  invoiceId?: string | null;
  providerPaymentId?: string | null;
  amountMinor?: bigint | null;
  currency?: string | null;
  respondBy?: Date | null;
}

// Inside the caller's transaction. skipDuplicates, not a caught unique
// violation: an error would abort the whole transaction. Returns the alert for
// notifyAlert() after the commit, or null when it was raised before.
export async function raiseAlert(
  tx: Pick<Client, 'billingAlert'>,
  input: AlertInput,
): Promise<AlertInput | null> {
  const { count } = await tx.billingAlert.createMany({
    data: [
      {
        kind: input.kind,
        detail: input.detail,
        subjectId: input.subjectId,
        userId: input.userId,
        subscriptionId: input.subscriptionId ?? null,
        invoiceId: input.invoiceId ?? null,
        providerPaymentId: input.providerPaymentId ?? null,
        amountMinor: input.amountMinor ?? null,
        currency: input.currency ?? null,
      },
    ],
    skipDuplicates: true,
  });
  return count > 0 ? input : null;
}

// After the commit. Not awaited by the caller; logs ids only.
export function notifyAlert(alert: AlertInput | null): void {
  if (!alert) {
    return;
  }
  logger.warn(
    `Billing alert ${alert.kind} (${alert.detail}) for user ${alert.userId ?? 'unknown'}, payment ${alert.providerPaymentId ?? 'none'}`,
  );
  void (async () => {
    const customer = await customerName(alert.userId);
    for (const master of await findMasterAccounts()) {
      mailer.send(
        billingAlertEmail(master, {
          kind: alert.kind,
          detail: alert.detail,
          customer,
          amount:
            alert.amountMinor !== null && alert.amountMinor !== undefined
              ? formatInr(alert.amountMinor)
              : null,
          providerPaymentId: alert.providerPaymentId ?? null,
          respondBy: alert.respondBy ?? null,
        }),
        master.id,
      );
    }
  })().catch((error: unknown) => {
    logger.error(
      `Could not email the master accounts about a billing alert: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}

const ALERT_FIELDS = {
  id: true,
  kind: true,
  detail: true,
  userId: true,
  subscriptionId: true,
  invoiceId: true,
  providerPaymentId: true,
  subjectId: true,
  amountMinor: true,
  currency: true,
  resolution: true,
  resolutionNote: true,
  resolvedAt: true,
  resolvedByUserId: true,
  createdAt: true,
} as const;

export interface AlertView {
  id: string;
  kind: BillingAlertKind;
  detail: string;
  userId: string | null;
  subscriptionId: string | null;
  invoiceId: string | null;
  providerPaymentId: string | null;
  subjectId: string;
  amountMinor: number | null;
  currency: string | null;
  resolution: BillingAlertResolution | null;
  resolutionNote: string | null;
  resolvedAt: Date | null;
  resolvedByUserId: string | null;
  createdAt: Date;
}

export const toAlertView = (row: {
  id: string;
  kind: BillingAlertKind;
  detail: string;
  userId: string | null;
  subscriptionId: string | null;
  invoiceId: string | null;
  providerPaymentId: string | null;
  subjectId: string;
  amountMinor: bigint | null;
  currency: string | null;
  resolution: BillingAlertResolution | null;
  resolutionNote: string | null;
  resolvedAt: Date | null;
  resolvedByUserId: string | null;
  createdAt: Date;
}): AlertView => ({
  ...row,
  amountMinor: row.amountMinor === null ? null : Number(row.amountMinor),
});

export async function listAlerts(
  status: 'open' | 'all' = 'open',
  userId?: string,
): Promise<AlertView[]> {
  const rows = await cipseqPrisma.billingAlert.findMany({
    where: {
      ...(status === 'open' ? { resolvedAt: null } : {}),
      ...(userId ? { userId } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: LIST_MAX,
    select: ALERT_FIELDS,
  });
  return rows.map(toAlertView);
}

// REFUNDED is set only by a refund (refunds.ts), never here.
export async function resolveAlert(
  alertId: string,
  resolution: Exclude<BillingAlertResolution, 'REFUNDED'>,
  note: string | null,
  byUserId: string,
): Promise<AlertView> {
  const { count } = await cipseqPrisma.billingAlert.updateMany({
    where: { id: alertId, resolvedAt: null },
    data: {
      resolution,
      resolutionNote: note,
      resolvedAt: new Date(),
      resolvedByUserId: byUserId,
    },
  });
  const row = await cipseqPrisma.billingAlert.findUnique({
    where: { id: alertId },
    select: ALERT_FIELDS,
  });
  if (!row) {
    throw new NotFoundException('No such alert');
  }
  if (count > 0) {
    logger.log(`Billing alert ${alertId} resolved: ${resolution}`);
  }
  return toAlertView(row);
}
