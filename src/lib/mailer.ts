import '../config/env.js';
import { Logger } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import {
  isDown,
  reportEstablished,
  reportLost,
  reportRestored,
} from './connection-events.js';

export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
}

// At most this many emails wait for an SMTP connection; beyond it new ones are
// dropped, so a flood of sign-ups can't grow memory without limit.
export const MAX_PENDING_EMAILS = 200;

// How long the server may take to connect, greet or answer, and how long one
// whole check may take. Some providers need 25 to 30 seconds to log in.
export const SMTP_TIMEOUT_MS = 45_000;

// An email that fails because of the connection is tried once more, after this.
export const RETRY_DELAY_MS = 5_000;

const logger = new Logger('Mailer');
const { EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS } = process.env;
const from = process.env.EMAIL_FROM;
const port = Number(EMAIL_PORT);

// Pooled, so a burst reuses two connections instead of opening one per email.
// The timeouts free a connection from a provider that stops answering.
const transport = EMAIL_HOST
  ? createTransport({
      host: EMAIL_HOST,
      port,
      // 465 is TLS from the first byte; other ports upgrade with STARTTLS.
      secure: port === 465,
      // A local catcher such as Mailpit takes no login.
      auth: EMAIL_USER ? { user: EMAIL_USER, pass: EMAIL_PASS } : undefined,
      pool: true,
      maxConnections: 2,
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: SMTP_TIMEOUT_MS,
      // Links in these emails sign people in, so they never travel in clear text.
      requireTLS: process.env.NODE_ENV === 'production',
    })
  : undefined;

// Each check logs in to the provider, and some slow down or block an account
// that logs in often, so every email sent or failed counts as a check too. The
// server is only logged in to when no email has gone out for this long,
export const SMTP_IDLE_CHECK_MS = 30 * 60_000;
// or, while it's down, this often, to notice that it's back.
export const SMTP_DOWN_CHECK_MS = 5 * 60_000;

// nodemailer's codes for "couldn't reach or talk to the server", as opposed to
// an error about one email (a refused recipient, a rejected message).
const CONNECTION_ERROR_CODES = new Set([
  'ECONNECTION',
  'ETIMEDOUT',
  'ESOCKET',
  'ECONNREFUSED',
  'EDNS',
  'ETLS',
  'EAUTH',
]);

let pending = 0;
// Emails that failed while SMTP was down; reported on the restored line.
let notSentDuringOutage = 0;
// What the last check or email showed. Until the first one it's `checking`.
let state: { status: 'checking' | 'up' } | { status: 'down'; code: string } = {
  status: 'checking',
};
let watching = false;
let nextCheck: NodeJS.Timeout | undefined;

// For /ready, which is public: our own words for nodemailer's codes, never the
// provider's message, which can hold an address or a host name.
const DOWN_REASONS: Record<string, string> = {
  EAUTH: 'login refused',
  ENOAUTH: 'login details missing',
  ECONNECTION: 'connection closed by the server',
  ECONNREFUSED: 'connection refused',
  ESOCKET: 'could not connect, or the connection dropped',
  ETIMEDOUT: 'no answer in time',
  EDNS: 'host name not found',
  ETLS: 'secure connection failed',
  EPROTOCOL: 'unexpected answer from the server',
};

// The error code only: an SMTP error message can echo the recipient back.
export const errorCode = (error: unknown): string =>
  String(
    (error as { code?: string; responseCode?: number }).code ??
      (error as { responseCode?: number }).responseCode ??
      'unknown',
  );

const isConnectionError = (error: unknown): boolean =>
  CONNECTION_ERROR_CODES.has(errorCode(error));

// A refused login isn't retried: the answer would be the same, and repeated
// failures can lock the account.
const isRetryable = (error: unknown): boolean =>
  isConnectionError(error) && errorCode(error) !== 'EAUTH';

// Sends, and tries once more after a connection error. If the connection broke
// after the provider had taken the email, it arrives twice, which is better
// than a lost code.
async function deliver(
  smtp: NonNullable<typeof transport>,
  email: Email,
): Promise<void> {
  try {
    await smtp.sendMail({ from, ...email });
  } catch (error) {
    if (!isRetryable(error)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    await smtp.sendMail({ from, ...email });
  }
}

// Connects, reads the greeting and logs in, without sending anything. Rejects
// with an Error whose message is the nodemailer code.
async function verify(): Promise<void> {
  if (!transport) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      transport.verify(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
            ),
          SMTP_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    throw new Error(errorCode(error), { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function scheduleCheck(): void {
  clearTimeout(nextCheck);
  if (!watching) {
    return;
  }
  nextCheck = setTimeout(
    () => void checkConnection(),
    state.status === 'down' ? SMTP_DOWN_CHECK_MS : SMTP_IDLE_CHECK_MS,
  );
  nextCheck.unref(); // never keeps the process alive on its own
}

async function checkConnection(): Promise<void> {
  try {
    await verify();
  } catch (error) {
    markDown((error as Error).message);
    return;
  }
  markUp();
}

function markDown(code: string): void {
  state = { status: 'down', code };
  reportLost('SMTP', code);
  scheduleCheck();
}

function markUp(): void {
  const first = state.status === 'checking';
  state = { status: 'up' };
  scheduleCheck();
  if (isDown('SMTP')) {
    const count = notSentDuringOutage;
    notSentDuringOutage = 0;
    reportRestored(
      'SMTP',
      count > 0
        ? {
            note: `${count} email${count === 1 ? '' : 's'} not sent during the outage`,
            metadata: { emailsNotSent: count },
          }
        : undefined,
    );
  } else if (first && watching) {
    logger.log('Connected to the SMTP server');
    reportEstablished('SMTP');
  }
}

// One object, so e2e tests can spy on `send` and read the links.
export const mailer = {
  // Never awaited by a request: it returns at once, and a slow or failing
  // provider can't change a response or reveal whether an account exists.
  // Logs carry the user id, never the address, link or token.
  send: (email: Email, userId: string): void => {
    if (!transport) {
      // Only reachable in tests: the env schema requires EMAIL_HOST elsewhere.
      return;
    }
    if (pending >= MAX_PENDING_EMAILS) {
      logger.error(`Email dropped, too many waiting (user ${userId})`);
      return;
    }

    pending += 1;
    deliver(transport, email)
      .then(markUp)
      .catch((error: unknown) => {
        // During an outage the failures are counted, not logged one by one:
        // the outage itself is one line, and the restored line has the count.
        if (isConnectionError(error)) {
          markDown(errorCode(error));
        }
        if (isDown('SMTP')) {
          notSentDuringOutage += 1;
          return;
        }
        logger.error(`Email not sent (user ${userId}): ${errorCode(error)}`);
      })
      .finally(() => {
        pending -= 1;
      });
  },

  // False only in tests, where the env schema allows no EMAIL_HOST.
  enabled: transport !== undefined,

  // Checks the server now, without making startup wait, then whenever
  // scheduleCheck() says. Only emails need SMTP, so the gateway starts and runs
  // without it.
  startWatch: (): void => {
    if (!transport || watching) {
      return;
    }
    watching = true;
    void checkConnection();
  },

  // For /ready: "up", "checking" or "down: CODE (reason)". The last known
  // state, so calling it never logs in to the provider.
  status: (): string => {
    if (!transport) {
      return 'not configured'; // only in tests
    }
    if (state.status !== 'down') {
      return state.status;
    }
    const reason = DOWN_REASONS[state.code];
    return reason ? `down: ${state.code} (${reason})` : `down: ${state.code}`;
  },

  // Resolves once every email handed to send() has been sent or has failed,
  // or after timeoutMs. For short-lived commands (src/cli/), which must not
  // exit with emails still being sent. The default allows for both tries.
  idle: async (
    timeoutMs = 2 * SMTP_TIMEOUT_MS + 2 * RETRY_DELAY_MS,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (pending > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  },

  // For shutdown: stops the checks and closes the pooled connections.
  close: (): void => {
    watching = false;
    clearTimeout(nextCheck);
    transport?.close();
  },
};
