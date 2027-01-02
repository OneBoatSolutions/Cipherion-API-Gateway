import '../config/env.js';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import {
  createAdminKey,
  findMasterAccounts,
  listAdminKeys,
  revokeAdminKey,
} from '../master/admin-keys.js';
import { loadMasterAccounts } from '../master/master-accounts.js';

// Admin API keys are managed only here, from the server or the container,
// never through a web route:
//
//   npm run admin-keys -- create --name "Admin dashboard" --as <master email>
//   npm run admin-keys -- list
//   npm run admin-keys -- revoke <keyId> --as <master email>
//
// `--as` names the master account the change is made for: it's audited
// under that account (admin_key.created / admin_key.revoked), and every master
// account is emailed, as before. The new key is printed once, on stdout, and
// never again; nothing here logs a key or an email.

export const EXIT = { ok: 0, usage: 1, refused: 2 } as const;

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = [
  'Usage:',
  '  npm run admin-keys -- create --name "<what it is for>" --as <master email>',
  '  npm run admin-keys -- list',
  '  npm run admin-keys -- revoke <keyId> --as <master email>',
].join('\n');

// The master account to act for: it must be in the master list, with an
// account whose email is verified.
async function masterFor(email: string): Promise<{ id: string } | null> {
  await loadMasterAccounts();
  const wanted = email.trim().toLowerCase();
  return (
    (await findMasterAccounts()).find(
      (master) => master.email.toLowerCase() === wanted,
    ) ?? null
  );
}

const when = (date: Date | null) => (date ? date.toISOString() : 'never');

export async function runAdminKeys(
  argv: string[],
  io: Output,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        name: { type: 'string' },
        as: { type: 'string' },
      },
    });
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return EXIT.usage;
  }
  const [command, keyId, ...extra] = parsed.positionals;
  const { name, as } = parsed.values;

  if (command === 'list' && !keyId && !name && !as) {
    const keys = await listAdminKeys();
    if (keys.length === 0) {
      io.out('No admin API keys.');
      return EXIT.ok;
    }
    for (const key of keys) {
      io.out(
        [
          key.id,
          key.revokedAt ? `revoked ${when(key.revokedAt)}` : 'active',
          `${key.keyPrefix}…`,
          JSON.stringify(key.name),
          `created ${when(key.createdAt)} by ${key.createdByUserId}`,
          `last used ${when(key.lastUsedAt)}`,
        ].join('  '),
      );
    }
    return EXIT.ok;
  }

  if (command === 'create' && !keyId && name?.trim() && as) {
    if (name.trim().length > 100) {
      io.err('--name is at most 100 characters');
      return EXIT.usage;
    }
    const master = await masterFor(as);
    if (!master) {
      io.err(
        '--as must be a master account with a verified email (see /admin/masters)',
      );
      return EXIT.refused;
    }
    try {
      const created = await createAdminKey(master.id, name.trim());
      io.out(`Created admin API key ${created.id} ("${created.name}").`);
      io.out('Copy it now: it is shown only this once.');
      io.out(created.key);
      return EXIT.ok;
    } catch (error) {
      if (error instanceof ConflictException) {
        io.err(error.message);
        return EXIT.refused;
      }
      throw error;
    }
  }

  if (command === 'revoke' && keyId && extra.length === 0 && !name && as) {
    const master = await masterFor(as);
    if (!master) {
      io.err(
        '--as must be a master account with a verified email (see /admin/masters)',
      );
      return EXIT.refused;
    }
    try {
      const changed = await revokeAdminKey(master.id, keyId);
      io.out(
        changed
          ? `Revoked admin API key ${keyId}. It stops working on its next request.`
          : `Admin API key ${keyId} was already revoked.`,
      );
      return EXIT.ok;
    } catch (error) {
      if (error instanceof NotFoundException) {
        io.err(`No admin API key ${keyId}.`);
        return EXIT.refused;
      }
      throw error;
    }
  }

  io.err(USAGE);
  return EXIT.usage;
}

// Run as a command: waits for the emails to the masters, then exits, which
// also closes the database pools.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const io: Output = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
  let code: number = EXIT.usage;
  try {
    code = await runAdminKeys(process.argv.slice(2), io);
    await mailer.idle();
  } catch (error) {
    io.err(`Failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    code = EXIT.usage;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
  process.exit(code);
}
