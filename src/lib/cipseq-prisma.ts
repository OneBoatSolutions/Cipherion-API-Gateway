import '../config/env.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/cipseq/client.js';
import { poolLimits } from './database-pool.js';
import { databasePoolConfig } from './database-tls.js';
import { watchDatabase } from './database-watch.js';
import { statementNames } from './statement-names.js';

// Client for the CipSeq database (prisma/cipseq/schema.prisma). It is separate
// from the auth database in lib/prisma.ts, so the two can't be joined.
const databaseUrl = process.env.CIPSEQ_DATABASE_URL;

if (!databaseUrl) {
  throw new Error('CIPSEQ_DATABASE_URL is not configured');
}

// Owned and watched like the auth database's pool in lib/prisma.ts; its size is
// CIPSEQ_DATABASE_POOL_MAX (default 10), with the same DATABASE_POOL_WAIT_MS.
export const cipseqPool = new Pool({
  ...databasePoolConfig(databaseUrl),
  ...poolLimits('CIPSEQ_DATABASE_POOL_MAX'),
});

watchDatabase(cipseqPool, 'CIPSEQ_DATABASE');

const adapter = new PrismaPg(cipseqPool, {
  disposeExternalPool: true,
  statementNameGenerator: statementNames(),
});

export const cipseqPrisma = new PrismaClient({ adapter });
