import { cipseqPrisma } from '../lib/cipseq-prisma.js';

export type AuditAction =
  | 'project.created'
  | 'project.initialized'
  | 'project.key_rotated'
  | 'project.updated'
  | 'project.archived'
  | 'project.unarchived'
  // Before archiving existed, this meant what project.archived means now. Rows
  // written since carry { permanent: true }.
  | 'project.deleted'
  | 'project.member_revoked'
  | 'group.created'
  | 'group.updated'
  | 'group.archived'
  | 'group.unarchived'
  // As with project.deleted, { permanent: true } marks a permanent delete.
  | 'group.deleted'
  | 'group.key_rotated'
  | 'group.member_role_changed'
  | 'group.member_revoked'
  | 'group.member_left'
  | 'invitation.created'
  | 'invitation.approved'
  | 'invitation.rejected'
  | 'invitation.cancelled'
  | 'invitation.accepted'
  | 'invitation.declined'
  | 'device.registered'
  | 'device.approval_requested'
  | 'device.approved'
  | 'device.rejected'
  | 'device.revoked'
  | 'device.deleted'
  | 'device.envelopes_created'
  | 'device.envelope_job_dismissed'
  | 'device.envelope_delivered'
  | 'device.certificate_enrolled'
  | 'device.certificate_renewed'
  | 'device.certificate_refused'
  | 'device.certificate_issue_failed'
  | 'device.certificate_notice_dismissed'
  // A device CipSeQ knows was refused: one not approved for the group, or a
  // removed or lost one used again (src/cipseq/access-refusals.ts).
  | 'device.access_refused'
  | 'device.access_notice_dismissed'
  | 'group.rotation_recommendation_dismissed'
  // The owner's other sessions, ended when they deleted a device. They live in
  // the auth database; the audit row is written after they're gone.
  | 'auth.sessions_revoked'
  // The account type lives in the auth database; its audit rows live here,
  // written after the change commits (src/dashboard/account-type.ts).
  | 'account.type_set'
  | 'account.company_renamed'
  // The phone number (src/dashboard/contact.ts). Never the number itself.
  | 'account.phone_set'
  | 'account.phone_removed'
  // Keys for GET /admin/metrics, managed by master accounts
  // (src/master/admin-keys.ts). Never the key itself.
  | 'admin_key.created'
  | 'admin_key.revoked'
  // Master accounts, added and removed with an admin API key
  // (src/master/master-accounts.ts). They live in the auth database; the
  // audit row is written after the change commits.
  | 'master.added'
  | 'master.removed'
  // Debug mode (src/master/debug-mode.ts), turned on or off by a master
  // account or with an admin API key. Its switch lives in Redis; the audit row
  // is written after it changes. Running out on its own isn't audited.
  | 'debug.enabled'
  | 'debug.disabled'
  // Every rate limit lifted for flood testing, or restored, with an admin API
  // key on a staging server (src/admin/rate-limit-switch.ts). Written after
  // the switch changes; running out isn't audited.
  | 'rate_limits.lifted'
  | 'rate_limits.restored'
  // A version of the Terms and Conditions, published with an admin API key
  // (src/terms/terms.ts). The row's user is the master account that created
  // the key; keyId says which key it was.
  | 'terms.published'
  // Paid tiers and prices, changed with an admin API key (src/billing/plans.ts).
  // Like terms.published, under the master account that created the key.
  | 'billing.plan_created'
  | 'billing.plan_updated'
  | 'billing.price_created'
  | 'billing.price_deactivated'
  // A user's subscription (src/billing/subscriptions.ts). status_changed is
  // written from the provider's own state, never from the browser.
  | 'subscription.created'
  | 'subscription.status_changed'
  | 'subscription.cancel_requested'
  // A company plan's invoices and seats (src/billing/company-billing.ts). paid
  // and expired are written from the provider's own state.
  | 'billing.invoice_issued'
  | 'billing.invoice_paid'
  | 'billing.invoice_expired'
  | 'billing.invoice_cancelled'
  | 'billing.seats_changed'
  | 'billing.payment_terms_changed'
  // A refund (src/billing/refunds.ts): through the admin API under the master
  // account that approved it, or from the provider's webhook under the customer.
  | 'billing.refund_created'
  | 'billing.refund_updated'
  // Not written yet: deleting an account isn't possible. Named now because the
  // master metrics count it; the delete-account work must write it.
  | 'account.deleted';

// Project and group events carry the name as it was at that moment, so the audit
// trail alone says what was created, renamed, archived or deleted, even after
// a permanent delete.
type NamedEvent = { name: string; changed?: string[]; permanent?: true };

// What changed a subscription or invoice. reconcile: the hourly check against
// the provider found what a lost webhook should have said.
type BillingSource =
  'webhook' | 'checkout' | 'user' | 'renewal' | 'reconcile' | 'admin';

type AuditMetadata =
  | NamedEvent
  | ({ groupId: string } & NamedEvent)
  | { groupId: string; invitationId: string }
  | { changed: string[] }
  | { fromVersion: number; toVersion: number }
  | { groupId: string; fromVersion: number; toVersion: number }
  | { groupId: string; targetUserId: string; role?: string }
  | { targetUserId: string }
  | { deviceId: string; groupId?: string }
  | { deviceId: string; groupIds: string[] }
  | { deviceId: string; lost: boolean; signedOutSessions?: number }
  | {
      deviceId: string;
      groupId: string;
      reason: 'NOT_APPROVED_FOR_GROUP';
      operation: 'ENCRYPT' | 'DECRYPT';
    }
  | {
      deviceId: string;
      groupIds: string[];
      reason: 'DEVICE_REMOVED' | 'DEVICE_LOST';
    }
  | { count: number; reason: 'device_deleted'; deviceId: string }
  | { groupId: string; gdekVersion: number; count?: number }
  | {
      deviceId: string;
      serialNumber: string;
      previousSerial: string | null;
      notAfter: string;
    }
  | { deviceId: string; serialNumber: string }
  | { deviceId: string; operation: string }
  | { noticeId: string }
  | { accountType: 'INDIVIDUAL' | 'COMPANY' }
  | { keyId: string; name: string }
  | { email: string; keyId: string; keyName: string }
  | { until: string | null; keyId?: string; keyName?: string }
  | {
      termsVersionId: string;
      version: string;
      contentSha256: string;
      keyId: string;
      keyName: string;
    }
  | {
      planId: string;
      code: string;
      changed?: string[];
      priceId?: string;
      keyId: string;
      keyName: string;
    }
  | {
      subscriptionId: string;
      planCode?: string;
      priceId?: string;
      from?: string;
      to?: string;
      source?: BillingSource;
      collection?: 'AUTOPAY' | 'INVOICE';
      seats?: number;
      paymentTermsDays?: number;
      keyId?: string;
      keyName?: string;
    }
  | {
      subscriptionId: string;
      invoiceId: string;
      kind: 'PERIOD' | 'SEATS';
      seats?: number | null;
      amountMinor?: string;
      source?: BillingSource;
      reason?: 'seats_changed';
      // Paid after the gateway had cancelled it or let it expire.
      late?: true;
    }
  | {
      refundId: string;
      // The provider's ids: pay_… and rfnd_…, never card or account details.
      providerPaymentId: string;
      providerRefundId?: string | null;
      invoiceId?: string | null;
      amountMinor: string;
      status: string;
      reason?: string;
      source: 'GATEWAY' | 'PROVIDER_DASHBOARD';
      alertId?: string | null;
      keyId?: string;
      keyName?: string;
    }
  | {
      subscriptionId: string;
      from: number;
      to: number;
      effective: 'NOW' | 'NEXT_PERIOD';
      source: 'user' | 'admin';
      invoiceId?: string;
      amountMinor?: string;
      keyId?: string;
      keyName?: string;
    }
  | {
      subscriptionId: string;
      from: number;
      to: number;
      keyId: string;
      keyName: string;
    }
  | {
      deviceId: string;
      groupId: string;
      gdekVersion: number;
      requestId: string;
      operation: 'ENCRYPT' | 'DECRYPT';
    };

// Runs inside the transaction of the change it records, so the two commit
// together. Metadata must never hold passphrases or key material. Names are
// allowed: they're what a lawful request about a deleted project asks for. A device isn't
// tied to one project, so its own events have no project id. Inside an interactive
// transaction, pass its client: the global one would commit on its own, even if
// the transaction rolled back.
export function auditEvent(
  userId: string,
  action: AuditAction,
  projectId: string | null,
  metadata?: AuditMetadata,
  client: Pick<typeof cipseqPrisma, 'auditEvent'> = cipseqPrisma,
) {
  return client.auditEvent.create({
    data: { userId, action, projectId, metadata },
  });
}
