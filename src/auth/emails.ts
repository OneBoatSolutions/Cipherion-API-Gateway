import type { Email } from '../lib/mailer.js';

// Names are chosen by whoever signs up, so they're escaped before going into HTML.
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

interface Recipient {
  name: string;
  email: string;
}

interface Content {
  subject: string;
  // The line inbox lists show next to the subject.
  preview: string;
  heading: string;
  // Plain sentences; escaped before going into HTML.
  paragraphs: string[];
  // A one-time code, shown large under the paragraphs. Never in the subject,
  // so it doesn't show on a lock screen.
  code?: string;
  // Under the code: how long it lasts, and what to do if it wasn't you.
  notes: string[];
}

const BRAND = '#4f46e5';
const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

// Tables and inline styles, because that's what Gmail and Outlook render
// reliably. No images, so nothing is fetched and nothing tracks opens.
function layout(content: Content, greetingName: string): string {
  const paragraph = (text: string) =>
    `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:#344054;">${escapeHtml(text)}</p>`;
  const note = (text: string) =>
    `<p style="margin:0 0 8px;font-size:13px;line-height:20px;color:#667085;">${escapeHtml(text)}</p>`;

  // No link anywhere: the code is typed into the Cipherion app, so there's
  // nothing in the email to phish with.
  const code = content.code
    ? `
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
            <tr>
              <td class="code" style="background:#f2f4f7;border:1px solid #eaecf0;border-radius:8px;padding:14px 24px;font-family:'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;font-size:30px;font-weight:700;line-height:36px;letter-spacing:8px;color:${BRAND};">${escapeHtml(content.code)}</td>
            </tr>
          </table>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${escapeHtml(content.subject)}</title>
  <style>
    @media (prefers-color-scheme: dark) {
      .page { background:#0c111d !important; }
      .card { background:#161b26 !important; border-color:#2a3140 !important; }
      .card p, .card h1 { color:#e4e7ec !important; }
      .card .code { background:#0c111d !important; border-color:#2a3140 !important; color:#a5b4fc !important; }
      .muted { color:#98a2b3 !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(content.preview)}</div>
  <table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f4f7;font-family:${FONT};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
          <tr>
            <td style="padding:0 0 20px;font-size:18px;font-weight:700;color:#101828;">
              <span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${BRAND};margin-right:8px;"></span>Cipherion
            </td>
          </tr>
          <tr>
            <td class="card" style="background:#ffffff;border:1px solid #eaecf0;border-radius:12px;padding:32px;">
              <h1 style="margin:0 0 20px;font-size:22px;line-height:30px;font-weight:700;color:#101828;">${escapeHtml(content.heading)}</h1>
              ${paragraph(`Hi ${greetingName},`)}
              ${content.paragraphs.map(paragraph).join('\n              ')}
              ${code}
              ${content.notes.map(note).join('\n              ')}
            </td>
          </tr>
          <tr>
            <td class="muted" style="padding:20px 8px 0;font-size:12px;line-height:18px;color:#98a2b3;text-align:center;">
              You're receiving this because of activity on your Cipherion account.<br>Cipherion will never ask for your password or passphrase by email.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function text(content: Content, name: string): string {
  return [
    `Hi ${name},`,
    '',
    ...content.paragraphs.flatMap((line) => [line, '']),
    ...(content.code ? [`Your code: ${content.code}`, ''] : []),
    ...content.notes,
    '',
    '-- ',
    'Cipherion. We will never ask for your password or passphrase by email.',
  ].join('\n');
}

function build(user: Recipient, content: Content): Email {
  return {
    to: user.email,
    subject: content.subject,
    // escapeHtml is applied inside layout(), so the raw name goes in here.
    html: layout(content, user.name),
    text: text(content, user.name),
  };
}

// Matches emailOTP's expiresIn in src/auth.ts.
export const CODE_LIFETIME_MINUTES = 10;
const CODE_NOTES = [
  `This code works once and expires in ${CODE_LIFETIME_MINUTES} minutes.`,
  'Never share it. Cipherion will never ask you for it by phone, chat or email.',
];

export const verificationCodeEmail = (user: Recipient, code: string): Email =>
  build(user, {
    subject: 'Verify your Cipherion email address',
    preview: 'Enter this code to finish setting up your account.',
    heading: 'Verify your email address',
    paragraphs: [
      'Thanks for creating a Cipherion account. Enter this code in Cipherion to confirm that this is your email address.',
    ],
    code,
    notes: [
      ...CODE_NOTES,
      "If you didn't create a Cipherion account, ignore this email.",
    ],
  });

export const passwordResetCodeEmail = (user: Recipient, code: string): Email =>
  build(user, {
    subject: 'Reset your Cipherion password',
    preview: 'Enter this code to choose a new password.',
    heading: 'Reset your password',
    paragraphs: [
      'We received a request to reset the password of your Cipherion account. Enter this code in Cipherion with your new password.',
      'Resetting your password signs you out on every device.',
    ],
    code,
    notes: [
      ...CODE_NOTES,
      "If you didn't ask for this, ignore this email. Your password stays the same.",
    ],
  });

export interface AccessAlertDetails {
  reason: 'NOT_APPROVED_FOR_GROUP' | 'DEVICE_REMOVED' | 'DEVICE_LOST';
  // False for the lost-device report, before any attempt.
  attempt: boolean;
  // The device is the recipient's own.
  toOwner: boolean;
  operation?: 'ENCRYPT' | 'DECRYPT';
  deviceName: string | null;
  deviceOs: string | null;
  deviceUserName: string | null;
  groupName: string | null;
  projectName: string | null;
  at: Date;
}

const ROTATE_NOTE =
  "If the device may have had this group's key, rotate the group's key so that new data uses a key it never had. Anything already decrypted and saved on the device can't be taken back.";

// What happened is told in the body only: subjects show on lock screens, so they
// carry no names. No link, like every other email here. Names are escaped in
// layout().
export function accessAlertEmail(
  user: Recipient,
  details: AccessAlertDetails,
): Email {
  const device = `"${details.deviceName ?? 'Unnamed device'}"${details.deviceOs ? ` (${details.deviceOs})` : ''}`;
  const owner = details.deviceUserName ?? 'A former member';
  const group =
    details.groupName && details.projectName
      ? `the group "${details.groupName}" in the project "${details.projectName}"`
      : 'one of your groups';
  const when = details.at.toUTCString();
  const lost = details.reason === 'DEVICE_LOST';

  if (!details.attempt) {
    return build(user, {
      subject: 'A device in one of your Cipherion groups was reported lost',
      preview: 'It was removed. Check whether the group needs a key rotation.',
      heading: 'A device was reported lost or stolen',
      paragraphs: [
        `${owner} reported their device ${device} as lost or stolen on ${when}. It had been approved for ${group}, and it has been removed from it.`,
        'It can no longer get keys from Cipherion. If anyone tries to use it, you will be told.',
      ],
      notes: [ROTATE_NOTE],
    });
  }

  if (details.reason === 'NOT_APPROVED_FOR_GROUP') {
    const action = details.operation === 'ENCRYPT' ? 'protect' : 'open';
    return build(user, {
      subject: 'Cipherion refused a device in one of your groups',
      preview: 'A device tried to use a group it is not approved for.',
      heading: 'A device was refused',
      paragraphs: [
        `${owner}'s device ${device} tried to ${action} data in ${group} on ${when}. It isn't approved for that group, so Cipherion refused it.`,
        'Further attempts from this device are counted in your Cipherion workspace.',
      ],
      notes: [
        "If you don't expect this, check with the device's owner. Only an approved device can protect or open the group's data.",
      ],
    });
  }

  const removed = lost ? 'reported lost or stolen' : 'removed';
  if (details.toOwner) {
    return build(user, {
      subject: 'Your removed Cipherion device was used',
      preview: 'Cipherion refused it.',
      heading: 'Your removed device was used',
      paragraphs: [
        `Your device ${device}, which was ${removed}, tried to reach Cipherion on ${when}. Cipherion refused it.`,
        'Further attempts are counted in your Cipherion workspace.',
      ],
      notes: [
        'If you still have the device, uninstall Cipherion from it.',
        "If you don't, someone else has it: change your password, which signs you out everywhere.",
      ],
    });
  }
  return build(user, {
    subject: lost
      ? 'A lost device from one of your Cipherion groups was used'
      : 'A removed device from one of your Cipherion groups was used',
    preview: 'Cipherion refused it.',
    heading: lost ? 'A lost device was used' : 'A removed device was used',
    paragraphs: [
      `${owner}'s device ${device}, which was ${removed}, tried to reach Cipherion on ${when}. It had been approved for ${group}. Cipherion refused it.`,
      'Further attempts are counted in your Cipherion workspace.',
    ],
    notes: [ROTATE_NOTE],
  });
}

export interface AdminKeyDetails {
  action: 'created' | 'revoked';
  keyName: string;
  actorName: string;
  actorEmail: string | null;
  at: Date;
}

// To every master account, for every admin API key created or revoked. Names
// are escaped in layout(). The key itself is never in an email.
export function adminKeyEmail(
  user: Recipient,
  details: AdminKeyDetails,
): Email {
  const who = details.actorEmail
    ? `${details.actorName} (${details.actorEmail})`
    : details.actorName;
  const when = details.at.toUTCString();
  if (details.action === 'created') {
    return build(user, {
      subject: 'A Cipherion admin API key was created',
      preview: 'It can use the admin routes.',
      heading: 'An admin API key was created',
      paragraphs: [
        `The admin API key "${details.keyName}" was created on the server for ${who} on ${when}.`,
        'It can use the admin routes (statistics, users, billing, terms, master accounts) until it is revoked on the server with "npm run admin-keys -- revoke".',
      ],
      notes: [
        "If you don't know about this key, revoke it on the server with “npm run admin-keys -- revoke”, and check who has access to the server.",
      ],
    });
  }
  return build(user, {
    subject: 'A Cipherion admin API key was revoked',
    preview: 'It no longer works.',
    heading: 'An admin API key was revoked',
    paragraphs: [
      `The admin API key "${details.keyName}" was revoked on the server for ${who} on ${when}. It no longer works.`,
    ],
    notes: [
      "If you didn't expect this, check with the other master accounts. A dashboard that used the key needs a new one.",
    ],
  });
}

export interface MasterAccountDetails {
  action: 'added' | 'removed';
  // The master account's email that was added or removed.
  email: string;
  keyName: string;
  at: Date;
}

// To every master account, and to the one removed, for every master account
// added or removed with an admin API key. Escaped in layout().
export function masterAccountEmail(
  user: Recipient,
  details: MasterAccountDetails,
): Email {
  const when = details.at.toUTCString();
  if (details.action === 'added') {
    return build(user, {
      subject: 'A Cipherion master account was added',
      preview: 'It has no plan limits and can manage admin API keys.',
      heading: 'A master account was added',
      paragraphs: [
        `${details.email} was made a master account with the admin API key "${details.keyName}" on ${when}.`,
        'Once its email is verified, it has no plan limits, sees the platform statistics, and can create admin API keys and approve refunds.',
      ],
      notes: [
        "If you don't know about this change, remove it in the admin dashboard and revoke that admin API key.",
      ],
    });
  }
  return build(user, {
    subject: 'A Cipherion master account was removed',
    preview: 'It is now an ordinary account.',
    heading: 'A master account was removed',
    paragraphs: [
      `${details.email} is no longer a master account. It was removed with the admin API key "${details.keyName}" on ${when}.`,
      'It now has the limits of its plan, and can no longer manage admin API keys or approve refunds. Admin API keys it created keep working until revoked.',
    ],
    notes: ["If you didn't expect this, check with the other master accounts."],
  });
}

export interface DebugModeDetails {
  action: 'enabled' | 'disabled';
  // When it turns itself off; only for enabled.
  until: Date | null;
  actorName: string;
  actorEmail: string | null;
  // Set when it was changed with an admin API key.
  keyName: string | null;
  at: Date;
}

// To every master account, each time debug mode is turned on or off. Names are
// escaped in layout().
export function debugModeEmail(
  user: Recipient,
  details: DebugModeDetails,
): Email {
  const who = details.actorEmail
    ? `${details.actorName} (${details.actorEmail})`
    : details.actorName;
  const how = details.keyName
    ? ` with the admin API key "${details.keyName}"`
    : '';
  const when = details.at.toUTCString();
  if (details.action === 'enabled') {
    return build(user, {
      subject: 'Cipherion debug mode was turned on',
      preview: 'Every request is printed on the gateway terminal.',
      heading: 'Debug mode was turned on',
      paragraphs: [
        `${who} turned debug mode on${how} on ${when}. It turns itself off on ${details.until!.toUTCString()}.`,
        'Until then, every request is printed on the gateway terminal: its method, path, status, time and the id of the user, device or admin key. Never a body, a header, a token or an email.',
      ],
      notes: [
        "If you don't know about this, turn it off in the admin dashboard.",
      ],
    });
  }
  return build(user, {
    subject: 'Cipherion debug mode was turned off',
    preview: 'Requests are no longer printed.',
    heading: 'Debug mode was turned off',
    paragraphs: [`${who} turned debug mode off${how} on ${when}.`],
    notes: ["If you didn't expect this, check with the other master accounts."],
  });
}

export interface RateLimitsDetails {
  action: 'lifted' | 'restored';
  // When they come back; only for lifted.
  until: Date | null;
  actorName: string;
  actorEmail: string | null;
  keyName: string;
  at: Date;
}

// To every master account, each time every rate limit is lifted or restored
// (staging only). Names are escaped in layout().
export function rateLimitsEmail(
  user: Recipient,
  details: RateLimitsDetails,
): Email {
  const who = details.actorEmail
    ? `${details.actorName} (${details.actorEmail})`
    : details.actorName;
  const when = details.at.toUTCString();
  if (details.action === 'lifted') {
    return build(user, {
      subject: 'Cipherion rate limits were lifted',
      preview: 'Every rate limit is off for flood testing.',
      heading: 'Every rate limit was lifted',
      paragraphs: [
        `${who} lifted every rate limit with the admin API key "${details.keyName}" on ${when}, for flood testing. They come back on ${details.until!.toUTCString()}.`,
        'Until then, requests, sign-ins, password and passphrase guesses and email codes are not limited on that server.',
      ],
      notes: [
        "If you don't know about this, restore them in the admin dashboard and revoke that admin API key on the server.",
      ],
    });
  }
  return build(user, {
    subject: 'Cipherion rate limits were restored',
    preview: 'The rate limits are back on.',
    heading: 'The rate limits were restored',
    paragraphs: [
      `${who} restored the rate limits with the admin API key "${details.keyName}" on ${when}.`,
    ],
    notes: ["If you didn't expect this, check with the other master accounts."],
  });
}

export interface TermsPublishedDetails {
  version: string;
  contentSha256: string;
  keyName: string;
  at: Date;
}

// To every master account, for every version of the Terms and Conditions
// published with an admin API key. The version label and key name are escaped
// in layout(). The text itself isn't sent.
export const termsPublishedEmail = (
  user: Recipient,
  details: TermsPublishedDetails,
): Email =>
  build(user, {
    subject: 'New Cipherion Terms and Conditions were published',
    preview: `Version ${details.version} is now the one every user must accept.`,
    heading: 'New Terms and Conditions were published',
    paragraphs: [
      `Version "${details.version}" was published with the admin API key "${details.keyName}" on ${details.at.toUTCString()}.`,
      'It is now the current version. Every user must accept it: existing users within 30 days, new users before they can use Cipherion.',
      `SHA-256 of the text: ${details.contentSha256}`,
    ],
    notes: [
      "If you don't know about this version, revoke that admin API key on the server (“npm run admin-keys -- revoke”) and publish the correct terms again.",
    ],
  });

export interface BillingChangeDetails {
  // One sentence each, such as 'The tier "Pro" (pro) was created.'
  changes: string[];
  keyName: string;
  at: Date;
}

// To every master account, for every paid tier or price created or changed
// with an admin API key. Names are escaped in layout().
export const billingChangeEmail = (
  user: Recipient,
  details: BillingChangeDetails,
): Email =>
  build(user, {
    subject: 'Cipherion billing plans were changed',
    preview: 'A paid tier or price was changed with an admin API key.',
    heading: 'Billing plans were changed',
    paragraphs: [
      ...details.changes,
      `Made with the admin API key "${details.keyName}" on ${details.at.toUTCString()}.`,
    ],
    notes: [
      "If you don't know about this change, revoke that admin API key on the server (“npm run admin-keys -- revoke”) and put the plans back.",
    ],
  });

export interface OverdueInvoiceDetails {
  // The company's name, or the account's name.
  customer: string;
  amount: string;
  dueAt: Date;
  invoiceId: string;
}

// To every master account, when an invoice with payment terms isn't paid by its
// due date. Nothing is switched off automatically. Names are escaped in layout().
export const overdueInvoiceEmail = (
  user: Recipient,
  details: OverdueInvoiceDetails,
): Email =>
  build(user, {
    subject: 'A Cipherion invoice is overdue',
    preview: `${details.customer} hasn't paid ${details.amount}.`,
    heading: 'An invoice is overdue',
    paragraphs: [
      `${details.customer} hasn't paid an invoice of ${details.amount}, due on ${details.dueAt.toUTCString()}.`,
      `Their plan stays in place: invoices with payment terms never switch it off. Follow up with them, or end the subscription with the admin API (invoice ${details.invoiceId}).`,
    ],
    notes: ['You get this once per invoice, from the hourly renewal job.'],
  });

export interface BillingAlertDetails {
  kind: 'UNSERVED_PAYMENT' | 'REFUND_FAILED' | 'DISPUTE';
  // Such as paid_after_end, charged_then_cancelled or a dispute's status.
  detail: string;
  // The company's name, or the account's name.
  customer: string;
  // Formatted, such as "₹1,650.00", or null when unknown.
  amount: string | null;
  providerPaymentId: string | null;
  // DISPUTE: the provider's deadline for an answer.
  respondBy?: Date | null;
}

const ALERT_TEXT: Record<
  BillingAlertDetails['kind'],
  { subject: string; heading: string; action: string }
> = {
  UNSERVED_PAYMENT: {
    subject: 'A Cipherion payment needs a refund or a fix',
    heading: 'A customer paid for nothing',
    action:
      'The gateway does not refund by itself. Check it with GET /admin/billing/payments/{paymentId}, then refund it with POST /admin/billing/refunds, or resolve the alert if the customer was looked after another way.',
  },
  REFUND_FAILED: {
    subject: 'A Cipherion refund failed',
    heading: 'A refund failed',
    action:
      "Razorpay could not return the money. Check the refund on Razorpay's dashboard and contact the customer.",
  },
  DISPUTE: {
    subject: 'A Cipherion payment is disputed',
    heading: 'A payment is disputed',
    action:
      "The customer's bank has opened a chargeback. Answer it on Razorpay's dashboard, and don't refund the payment as well: the money would go back twice.",
  },
};

// To every master account, once per alert (src/billing/alerts.ts). Names are
// escaped in layout().
export function billingAlertEmail(
  user: Recipient,
  details: BillingAlertDetails,
): Email {
  const text = ALERT_TEXT[details.kind];
  return build(user, {
    subject: text.subject,
    preview: `${details.customer}: ${details.detail.replaceAll('_', ' ')}.`,
    heading: text.heading,
    paragraphs: [
      `Customer: ${details.customer}. What happened: ${details.detail.replaceAll('_', ' ')}.`,
      [
        details.amount ? `Amount: ${details.amount}.` : null,
        details.providerPaymentId
          ? `Payment: ${details.providerPaymentId}.`
          : null,
        details.respondBy
          ? `Answer by: ${details.respondBy.toUTCString()}.`
          : null,
      ]
        .filter(Boolean)
        .join(' '),
      text.action,
    ].filter((line) => line !== ''),
    notes: [
      'You get this once per alert. Open alerts are listed at GET /admin/billing/alerts.',
    ],
  });
}

export interface RefundNoticeDetails {
  customer: string;
  amount: string;
  providerPaymentId: string;
  // Such as "duplicate"; null for one made on Razorpay's dashboard.
  reason: string | null;
  // The approving master account and the admin API key; null for one made on
  // Razorpay's dashboard.
  approvedBy: { name: string; keyName: string } | null;
}

// To every master account, once per refund. Names are escaped in layout().
export const refundNoticeEmail = (
  user: Recipient,
  details: RefundNoticeDetails,
): Email =>
  build(user, {
    subject: 'A Cipherion customer was refunded',
    preview: `${details.customer}: ${details.amount}.`,
    heading: 'A customer was refunded',
    paragraphs: [
      `${details.customer} was refunded ${details.amount} of payment ${details.providerPaymentId}${details.reason ? ` (${details.reason})` : ''}.`,
      details.approvedBy
        ? `Approved by ${details.approvedBy.name}, with the admin API key "${details.approvedBy.keyName}".`
        : "It was made on Razorpay's dashboard, not through Cipherion.",
    ],
    notes: [
      "If you don't know about this refund, revoke that admin API key and change that master account's password.",
    ],
  });

export interface RefundEmailDetails {
  // Formatted, such as "₹1,650.00".
  amount: string;
  // The payment it returns, as the customer's bank statement shows it.
  providerPaymentId: string;
}

// To the customer, once per refund, the first time the gateway learns of it.
export const refundEmail = (
  user: Recipient,
  details: RefundEmailDetails,
): Email =>
  build(user, {
    subject: 'Cipherion has refunded your payment',
    preview: `${details.amount} is on its way back to you.`,
    heading: 'Your refund is on its way',
    paragraphs: [
      `We've refunded ${details.amount} of your payment ${details.providerPaymentId}.`,
      'It goes back to the card, UPI or bank account you paid with. Banks usually take 5–7 working days to show it.',
    ],
    notes: [
      'Your refund receipt comes from Razorpay, our payment provider.',
      "If it hasn't arrived after 7 working days, contact Cipherion support with the payment id above.",
    ],
  });

export type SubscriptionEmailKind =
  'activated' | 'payment_pending' | 'halted' | 'cancel_scheduled' | 'ended';

export interface SubscriptionEmailDetails {
  kind: SubscriptionEmailKind;
  planName: string;
  periodEnd: Date | null;
  // INVOICE: a company plan paid by an invoice each period, not by autopay.
  byInvoice?: boolean;
}

const until = (date: Date | null) =>
  date ? ` on ${date.toUTCString()}` : ' at the end of the paid period';

// To the subscriber, when their subscription changes state. Receipts and GST
// invoices come from the payment provider. The tier name is escaped in layout().
export function subscriptionEmail(
  user: Recipient,
  { kind, planName, periodEnd, byInvoice = false }: SubscriptionEmailDetails,
): Email {
  switch (kind) {
    case 'activated':
      if (byInvoice) {
        return build(user, {
          subject: 'Your Cipherion subscription is active',
          preview: `The ${planName} plan's limits now apply to your account.`,
          heading: 'Your subscription is active',
          paragraphs: [
            `Thank you. Your ${planName} subscription is active, and its limits now apply to your account.`,
            `The current period ends${until(periodEnd)}. The invoice for the next one is emailed a few days before.`,
          ],
          notes: [
            'Your receipts and GST invoices come from Razorpay, our payment provider.',
          ],
        });
      }
      return build(user, {
        subject: 'Your Cipherion subscription is active',
        preview: `The ${planName} plan's limits now apply to your account.`,
        heading: 'Your subscription is active',
        paragraphs: [
          `Thank you. Your ${planName} subscription is active, and its limits now apply to your account.`,
          `The current period ends${until(periodEnd)}, and it renews automatically.`,
        ],
        notes: [
          'Your receipt and GST invoice come from Razorpay, our payment provider.',
        ],
      });
    case 'payment_pending':
      if (byInvoice) {
        return build(user, {
          subject: 'Your Cipherion invoice is unpaid',
          preview: 'Pay it to keep your plan.',
          heading: "Your next period's invoice is unpaid",
          paragraphs: [
            `The period of your ${planName} subscription has ended, and the invoice for the next one hasn't been paid.`,
            'Your plan stays for a few more days. Pay the invoice from the billing page in Cipherion, or from the link Razorpay emailed you.',
          ],
          notes: [
            "If it isn't paid, your account moves to the free plan. Nothing you created is removed.",
          ],
        });
      }
      return build(user, {
        subject: 'Your Cipherion renewal payment failed',
        preview: "We'll try again. Your plan stays for now.",
        heading: "Your renewal payment didn't go through",
        paragraphs: [
          `The payment to renew your ${planName} subscription failed. Razorpay will try again over the next few days.`,
          'Your plan stays in place meanwhile. Check that your card or UPI mandate is still valid.',
        ],
        notes: [
          'If every retry fails, your account moves to the free plan. Nothing you created is removed.',
        ],
      });
    case 'halted':
      return build(user, {
        subject: 'Your Cipherion subscription was stopped',
        preview: 'The renewal payment failed after several tries.',
        heading: 'Your subscription was stopped',
        paragraphs: [
          `The renewal of your ${planName} subscription failed after several tries, so it was stopped.`,
          'Your account is on the free plan now. Nothing you created was removed, but you can only add more within the free limits.',
        ],
        notes: ['Subscribe again in Cipherion to get your plan back.'],
      });
    case 'cancel_scheduled':
      return build(user, {
        subject: 'Your Cipherion subscription was cancelled',
        preview: 'It ends with the period you paid for.',
        heading: 'Your subscription was cancelled',
        paragraphs: [
          `Your ${planName} subscription won't renew. Its limits apply until it ends${until(periodEnd)}; then your account moves to the free plan.`,
          'Nothing you created is removed.',
        ],
        notes: [
          "If you didn't cancel it, change your password and contact Cipherion support.",
        ],
      });
    case 'ended':
      return build(user, {
        subject: 'Your Cipherion subscription has ended',
        preview: 'Your account is on the free plan now.',
        heading: 'Your subscription has ended',
        paragraphs: [
          `Your ${planName} subscription has ended, and your account is on the free plan now.`,
          'Nothing you created was removed, but you can only add more within the free limits.',
        ],
        notes: ['Subscribe again in Cipherion whenever you like.'],
      });
  }
}

// No link: the gateway doesn't know the frontend's address, and a link in an
// unexpected security email is what phishing looks like.
export const passwordChangedEmail = (user: Recipient, when: Date): Email =>
  build(user, {
    subject: 'Your Cipherion password was changed',
    preview: "If this wasn't you, reset your password now.",
    heading: 'Your password was changed',
    paragraphs: [
      `The password of your Cipherion account was changed on ${when.toUTCString()}.`,
      'Every other device and browser was signed out. The one used to make the change stays signed in.',
    ],
    notes: [
      "If this was you, there's nothing else to do.",
      'If this wasn\'t you, reset your password straight away with "Forgot password" on the Cipherion sign-in page. That signs out everyone, including whoever changed it.',
    ],
  });
