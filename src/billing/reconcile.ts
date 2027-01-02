import { Logger } from '@nestjs/common';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { ENDED } from './billing-common.js';
import { settleInvoice } from './company-billing.js';
import { billingProvider, razorpayConfig } from './razorpay.js';
import { applySubscriptionState, upsertInvoice } from './subscriptions.js';

// The provider is asked what the webhooks should have said, in case one was
// lost (Razorpay retries for about a day). Hourly: invoices still open, and
// autopay checkouts not finished. Once a day: every autopay subscription and
// its charges. Everything found goes through the same apply functions as a
// webhook (audited with source 'reconcile'), under the same locks, so it's
// safe to run twice or beside a webhook. Never cancels an invoice, never
// refunds.

const logger = new Logger('BillingReconcile');

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
// Leaves the webhook time to arrive first.
const SETTLE_AFTER_MS = 15 * MINUTE_MS;
// An autopay checkout never paid is cancelled after this, like an invoice.
export const CHECKOUT_TIMEOUT_DAYS = 8;
// The daily pass runs in the first hourly run from this UTC hour.
const DAILY_HOUR_UTC = 2;
// Between calls to the provider, to stay well inside its rate limit.
const PAUSE_MS = 200;
const RUN_EVERY_MS = 60 * MINUTE_MS;
// Charges looked at per subscription in the daily pass.
const USER_SUBSCRIPTIONS_MAX = 20;

export interface ReconcileRun {
  checked: number;
  changed: number;
  failed: number;
}

const pause = (ms: number) =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

const errorName = (error: unknown) =>
  error instanceof Error ? error.name : 'unknown error';

// An open invoice the gateway issued: applied if Razorpay says it was paid or
// expired. Returns whether it changed.
async function checkInvoice(providerInvoiceId: string): Promise<boolean> {
  const status = await settleInvoice(providerInvoiceId, {
    cancel: false,
    source: 'reconcile',
  });
  return status !== 'issued';
}

// An autopay subscription: its state, and with `charges` its paid invoices.
// A checkout left unpaid too long is cancelled. Returns whether anything
// changed.
async function checkAutopay(
  sub: { providerSubscriptionId: string; status: string; createdAt: Date },
  charges: boolean,
  now: Date,
): Promise<boolean> {
  const provider = billingProvider();
  let state = await provider.fetchSubscription(sub.providerSubscriptionId);
  if (
    state.status === 'CREATED' &&
    now.getTime() - sub.createdAt.getTime() > CHECKOUT_TIMEOUT_DAYS * DAY_MS
  ) {
    state = await provider.cancelSubscription(
      sub.providerSubscriptionId,
      false,
    );
  }
  let changed = await applySubscriptionState(state, now, 'reconcile');
  if (!charges) {
    return changed;
  }
  await pause(PAUSE_MS);
  const invoices = (
    await provider.listSubscriptionInvoices(sub.providerSubscriptionId)
  ).filter(({ status }) => status === 'paid');
  if (invoices.length === 0) {
    return changed;
  }
  const stored = new Map(
    (
      await cipseqPrisma.billingInvoice.findMany({
        where: {
          providerInvoiceId: {
            in: invoices.map(({ providerInvoiceId }) => providerInvoiceId),
          },
        },
        select: { providerInvoiceId: true, status: true },
      })
    ).map((row) => [row.providerInvoiceId, row.status]),
  );
  for (const invoice of invoices) {
    if (stored.get(invoice.providerInvoiceId) === invoice.status) {
      continue;
    }
    await cipseqPrisma.$transaction((tx) => upsertInvoice(tx, invoice));
    logger.log(
      `Reconciled a charge of subscription ${sub.providerSubscriptionId}`,
    );
    changed = true;
  }
  return changed;
}

async function each<T>(
  run: ReconcileRun,
  items: T[],
  label: (item: T) => string,
  check: (item: T) => Promise<boolean>,
  pauseMs: number,
): Promise<void> {
  for (const item of items) {
    run.checked++;
    try {
      if (await check(item)) {
        run.changed++;
      }
    } catch (error) {
      run.failed++;
      logger.error(`Reconcile of ${label(item)} failed: ${errorName(error)}`);
    }
    await pause(pauseMs);
  }
}

const AUTOPAY_FIELDS = {
  id: true,
  providerSubscriptionId: true,
  status: true,
  createdAt: true,
} as const;

const withProviderId = <T extends { providerSubscriptionId: string | null }>(
  rows: T[],
) =>
  rows.filter(
    (row): row is T & { providerSubscriptionId: string } =>
      row.providerSubscriptionId !== null,
  );

export async function runReconciliation(
  now = new Date(),
  { daily = false, pauseMs = PAUSE_MS } = {},
): Promise<ReconcileRun> {
  const run: ReconcileRun = { checked: 0, changed: 0, failed: 0 };
  const settled = new Date(now.getTime() - SETTLE_AFTER_MS);

  const openInvoices = await cipseqPrisma.billingInvoice.findMany({
    where: {
      status: 'issued',
      kind: { in: ['PERIOD', 'SEATS'] },
      createdAt: { lt: settled },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, providerInvoiceId: true },
  });
  await each(
    run,
    openInvoices,
    ({ id }) => `invoice ${id}`,
    ({ providerInvoiceId }) => checkInvoice(providerInvoiceId),
    pauseMs,
  );

  const autopay = withProviderId(
    await cipseqPrisma.subscription.findMany({
      where: {
        collection: 'AUTOPAY',
        ...(daily
          ? { status: { notIn: ENDED } }
          : { status: 'CREATED', createdAt: { lt: settled } }),
      },
      orderBy: { createdAt: 'asc' },
      select: AUTOPAY_FIELDS,
    }),
  );
  await each(
    run,
    autopay,
    ({ id }) => `subscription ${id}`,
    (sub) => checkAutopay(sub, daily, now),
    pauseMs,
  );
  if (run.changed > 0 || run.failed > 0) {
    logger.log(
      `Reconciliation${daily ? ' (daily)' : ''}: ${run.checked} checked, ${run.changed} changed, ${run.failed} failed`,
    );
  }
  return run;
}

// The admin's Re-sync for one customer: every open invoice, and every
// autopay subscription not ended (plus recent ended ones) with its charges.
export async function reconcileUser(
  userId: string,
  now = new Date(),
): Promise<ReconcileRun> {
  const run: ReconcileRun = { checked: 0, changed: 0, failed: 0 };
  const openInvoices = await cipseqPrisma.billingInvoice.findMany({
    where: { userId, status: 'issued', kind: { in: ['PERIOD', 'SEATS'] } },
    select: { id: true, providerInvoiceId: true },
  });
  await each(
    run,
    openInvoices,
    ({ id }) => `invoice ${id}`,
    ({ providerInvoiceId }) => checkInvoice(providerInvoiceId),
    0,
  );
  const autopay = withProviderId(
    await cipseqPrisma.subscription.findMany({
      where: { userId, collection: 'AUTOPAY' },
      orderBy: { createdAt: 'desc' },
      take: USER_SUBSCRIPTIONS_MAX,
      select: AUTOPAY_FIELDS,
    }),
  );
  await each(
    run,
    autopay,
    ({ id }) => `subscription ${id}`,
    (sub) => checkAutopay(sub, true, now),
    0,
  );
  return run;
}

// Started from main.ts: five minutes after startup (after the renewal job's
// first run), then every hour; the first run from 02:00 UTC each day is the
// daily pass. Never overlaps itself on this instance, and is skipped while
// Razorpay isn't configured.
export function scheduleReconciliation(): void {
  let running = false;
  let lastDaily = '';
  const tick = async () => {
    if (running || !razorpayConfig()) {
      return;
    }
    running = true;
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const daily = now.getUTCHours() >= DAILY_HOUR_UTC && lastDaily !== today;
    try {
      await runReconciliation(now, { daily });
      if (daily) {
        lastDaily = today;
      }
    } catch (error) {
      logger.error(`Reconciliation failed: ${errorName(error)}`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void tick(), 5 * MINUTE_MS).unref();
  setInterval(() => void tick(), RUN_EVERY_MS).unref();
}
