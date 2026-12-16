import {
  accessAlertEmail,
  type AccessAlertDetails,
  adminKeyEmail,
  escapeHtml,
  passwordChangedEmail,
  passwordResetCodeEmail,
  billingAlertEmail,
  billingChangeEmail,
  masterAccountEmail,
  refundEmail,
  refundNoticeEmail,
  subscriptionEmail,
  termsPublishedEmail,
  verificationCodeEmail,
} from './emails.js';

describe('auth emails', () => {
  const code = '048213';
  const user = {
    name: '<script>alert(1)</script>',
    email: 'ada@cipherion.test',
  };

  it('escapes HTML', () => {
    expect(escapeHtml(`<b>"Tom" & 'Jerry'</b>`)).toBe(
      '&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;',
    );
  });

  it.each([
    [
      'verification',
      verificationCodeEmail,
      'Verify your Cipherion email address',
    ],
    ['password reset', passwordResetCodeEmail, 'Reset your Cipherion password'],
  ])('builds the %s email with the code and no link', (_, build, subject) => {
    const email = build(user, code);

    expect(email.to).toBe(user.email);
    expect(email.subject).toBe(subject);
    // Never on a lock screen.
    expect(email.subject).not.toContain(code);
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('Hi &lt;script&gt;alert(1)&lt;/script&gt;,');
    expect(email.html).toContain(`>${code}</td>`);
    expect(email.html).not.toMatch(/<a |href=|<img|src=/);
    expect(email.text).toContain(`Your code: ${code}`);
    expect(email.text).toContain('expires in 10 minutes');
    expect(email.text).toContain('Never share it');
  });

  it('builds the password changed email without a link or code', () => {
    const when = new Date('2026-11-11T08:30:00Z');
    const email = passwordChangedEmail(user, when);

    expect(email.subject).toBe('Your Cipherion password was changed');
    expect(email.html).not.toContain('<script>');
    expect(email.html).not.toContain('<a ');
    expect(email.text).not.toContain('Your code');
    expect(email.text).toContain(when.toUTCString());
    expect(email.text).toContain('Forgot password');
  });

  describe('access alerts', () => {
    const details: AccessAlertDetails = {
      reason: 'NOT_APPROVED_FOR_GROUP',
      attempt: true,
      toOwner: false,
      operation: 'DECRYPT',
      deviceName: '<img src=x>',
      deviceOs: 'WINDOWS',
      deviceUserName: 'Grace',
      groupName: 'Finance',
      projectName: 'Payments',
      at: new Date('2026-12-04T10:00:00Z'),
    };

    it.each<[string, Partial<AccessAlertDetails>, string]>([
      ['an unapproved device', {}, 'tried to open data'],
      [
        'a lost-device report',
        { reason: 'DEVICE_LOST', attempt: false },
        'reported their device',
      ],
      [
        'a removed device, to an admin',
        { reason: 'DEVICE_REMOVED' },
        'which was removed',
      ],
      [
        'a lost device, to its owner',
        { reason: 'DEVICE_LOST', toOwner: true },
        'Your device',
      ],
    ])(
      'builds %s with no names in the subject and no link',
      (_, change, phrase) => {
        const email = accessAlertEmail(user, { ...details, ...change });

        expect(email.to).toBe(user.email);
        expect(email.text).toContain(phrase);
        for (const name of ['Grace', 'Finance', 'Payments', 'img']) {
          expect(email.subject).not.toContain(name);
        }
        expect(email.html).not.toContain('<img src=x>');
        expect(email.html).not.toMatch(/href=/);
      },
    );

    it('tells admins to consider rotating the key after a lost device, and the owner to change their password', () => {
      expect(
        accessAlertEmail(user, {
          ...details,
          reason: 'DEVICE_LOST',
          attempt: false,
        }).text,
      ).toContain("rotate the group's key");
      expect(
        accessAlertEmail(user, {
          ...details,
          reason: 'DEVICE_LOST',
          toOwner: true,
        }).text,
      ).toContain('change your password');
    });
  });
  describe('admin key emails', () => {
    const details = {
      keyName: '<img src=x>',
      actorName: 'Ada',
      actorEmail: 'ada@example.com',
      at: new Date('2026-12-04T10:00:00Z'),
    };

    it('says who created which key, escaped, and never contains a key', () => {
      const email = adminKeyEmail(user, { ...details, action: 'created' });
      expect(email.subject).toBe('A Cipherion admin API key was created');
      expect(email.subject).not.toContain('<img');
      expect(email.html).toContain('&lt;img src=x&gt;');
      expect(email.html).not.toContain('<img src=x>');
      expect(email.text).toContain('Ada (ada@example.com)');
      expect(email.text).not.toContain('cip_admin_');
    });

    it('tells of a revoked key', () => {
      const email = adminKeyEmail(user, { ...details, action: 'revoked' });
      expect(email.subject).toBe('A Cipherion admin API key was revoked');
      expect(email.text).toContain('no longer works');
    });
  });

  it('tells the master accounts of a master added or removed, escaping the key name', () => {
    const details = {
      email: 'new@cipherion.test',
      keyName: 'Dashboard <img src=x>',
      at: new Date('2026-12-16T10:00:00Z'),
    };
    const added = masterAccountEmail(user, { ...details, action: 'added' });
    expect(added.subject).toBe('A Cipherion master account was added');
    expect(added.text).toContain(
      'new@cipherion.test was made a master account',
    );
    expect(added.html).toContain('Dashboard &lt;img src=x&gt;');
    expect(added.html).not.toContain('<img src=x>');

    const removed = masterAccountEmail(user, { ...details, action: 'removed' });
    expect(removed.subject).toBe('A Cipherion master account was removed');
    expect(removed.text).toContain(
      'new@cipherion.test is no longer a master account',
    );
  });

  it('tells the master accounts of new terms, escaping the labels', () => {
    const email = termsPublishedEmail(user, {
      version: '<b>2026-12</b>',
      contentSha256: 'a'.repeat(64),
      keyName: 'Dashboard <img src=x>',
      at: new Date('2026-12-05T10:00:00Z'),
    });

    expect(email.subject).toBe(
      'New Cipherion Terms and Conditions were published',
    );
    expect(email.html).toContain('&lt;b&gt;2026-12&lt;/b&gt;');
    expect(email.html).toContain('Dashboard &lt;img src=x&gt;');
    expect(email.html).not.toContain('<img src=x>');
    expect(email.text).toContain('a'.repeat(64));
    expect(email.text).toContain('Sat, 05 Dec 2026 10:00:00 GMT');
  });

  it('tells the master accounts of billing changes, escaping the names', () => {
    const email = billingChangeEmail(user, {
      changes: ['The tier "<b>Pro</b>" (pro) was created.'],
      keyName: 'Dashboard <img src=x>',
      at: new Date('2026-12-05T10:00:00Z'),
    });
    expect(email.subject).toBe('Cipherion billing plans were changed');
    expect(email.html).toContain('&lt;b&gt;Pro&lt;/b&gt;');
    expect(email.html).not.toContain('<img src=x>');
    expect(email.text).toContain('Sat, 05 Dec 2026 10:00:00 GMT');
  });

  it('alerts the master accounts once, escaping the customer name', () => {
    const email = billingAlertEmail(user, {
      kind: 'DISPUTE',
      detail: 'dispute_open',
      customer: 'Acme <img src=x>',
      amount: '₹297.00',
      providerPaymentId: 'pay_1',
      respondBy: new Date('2027-05-10T00:00:00Z'),
    });
    expect(email.subject).toBe('A Cipherion payment is disputed');
    expect(email.html).not.toContain('<img src=x>');
    expect(email.text).toContain('dispute open');
    expect(email.text).toContain('Payment: pay_1.');
    expect(email.text).toContain('Mon, 10 May 2027 00:00:00 GMT');
    expect(email.text).toContain("don't refund the payment as well");
  });

  it('tells a customer their refund is on its way, and the masters who approved it', () => {
    const refund = refundEmail(user, {
      amount: '₹297.00',
      providerPaymentId: 'pay_1',
    });
    expect(refund.subject).toBe('Cipherion has refunded your payment');
    expect(refund.text).toContain('₹297.00 of your payment pay_1');
    expect(refund.text).toContain('5–7 working days');

    const notice = refundNoticeEmail(user, {
      customer: 'Acme',
      amount: '₹297.00',
      providerPaymentId: 'pay_1',
      reason: 'paid after end',
      approvedBy: { name: 'Grace <b>', keyName: 'Dashboard' },
    });
    expect(notice.html).toContain('Grace &lt;b&gt;');
    expect(notice.text).toContain('(paid after end)');
    expect(
      refundNoticeEmail(user, {
        customer: 'Acme',
        amount: '₹297.00',
        providerPaymentId: 'pay_1',
        reason: null,
        approvedBy: null,
      }).text,
    ).toContain("made on Razorpay's dashboard");
  });

  describe('subscription emails', () => {
    const periodEnd = new Date('2027-01-01T00:00:00Z');
    const cases = [
      ['activated', 'Your Cipherion subscription is active'],
      ['payment_pending', 'Your Cipherion renewal payment failed'],
      ['halted', 'Your Cipherion subscription was stopped'],
      ['cancel_scheduled', 'Your Cipherion subscription was cancelled'],
      ['ended', 'Your Cipherion subscription has ended'],
    ] as const;

    it.each(cases)(
      'has a subject for %s, with no tier name in it',
      (kind, subject) => {
        const email = subscriptionEmail(user, {
          kind,
          planName: '<i>Pro</i>',
          periodEnd,
        });
        expect(email.subject).toBe(subject);
        expect(email.html).toContain('&lt;i&gt;Pro&lt;/i&gt;');
        expect(email.html).not.toContain('<i>Pro</i>');
      },
    );

    it('says when a cancelled subscription ends', () => {
      const email = subscriptionEmail(user, {
        kind: 'cancel_scheduled',
        planName: 'Pro',
        periodEnd,
      });
      expect(email.text).toContain('Fri, 01 Jan 2027 00:00:00 GMT');
    });
  });
});
