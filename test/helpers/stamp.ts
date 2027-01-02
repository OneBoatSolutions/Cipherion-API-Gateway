import { randomBytes } from 'node:crypto';

// Marks a test file's rows (emails, names, fake provider ids) in the shared
// dev databases. Every e2e file runs in parallel, so two can start in the same
// millisecond: Date.now() alone then gave them the same emails and fake ids.
// Hex only (the millisecond's digits, then 6 random hex characters), so it
// also fits in a hex certificate serial.
export const testStamp = (): string =>
  `${Date.now()}${randomBytes(3).toString('hex')}`;
