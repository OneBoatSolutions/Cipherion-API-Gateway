import '../config/env.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { poolLimits } from './database-pool.js';
import { databasePoolConfig } from './database-tls.js';
import { watchDatabase } from './database-watch.js';
import { statementNames } from './statement-names.js';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is not configured');
}

// The gateway owns the pool so it can watch its connection. Its size is
// DATABASE_POOL_MAX (default 10); a query that gets no connection within
// DATABASE_POOL_WAIT_MS (default 2 s), because the pool is full or the database
// is dead, fails instead of hanging the request, and the request answers 503
// (src/lib/database-unavailable.filter.ts).
export const pool = new Pool({
  ...databasePoolConfig(databaseUrl),
  ...poolLimits('DATABASE_POOL_MAX'),
});

watchDatabase(pool, 'AUTH_DATABASE');

// disposeExternalPool: prisma.$disconnect() also closes the pool.
const adapter = new PrismaPg(pool, {
  disposeExternalPool: true,
  statementNameGenerator: statementNames(),
});

export const prisma = new PrismaClient({ adapter });
