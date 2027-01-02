import {
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '../generated/cipseq/client.js';
import type {
  MasterMetricsRangeQuery,
  MasterMetricsRangeResponse,
  MasterMetricsResponse,
} from './master-metrics.dto.js';
import { MAX_RANGE_DAYS, rangeMetrics } from './master-metrics.js';
import { readMasterMetrics } from './master-metrics-snapshot.js';

const logger = new Logger('MasterMetrics');

const DAY_MS = 24 * 60 * 60 * 1000;
// A dashboard's clock may run a little ahead of ours.
const CLOCK_SKEW_MS = 60_000;

export const isCustomRange = (query: MasterMetricsRangeQuery): boolean =>
  query.from !== undefined || query.to !== undefined;

export function parseRange(
  query: MasterMetricsRangeQuery,
  now = new Date(),
): { start: Date; end: Date } {
  if (query.from === undefined || query.to === undefined) {
    throw new BadRequestException('Send both from and to, or neither');
  }
  const start = new Date(query.from);
  const end = new Date(query.to);
  if (start >= end) {
    throw new BadRequestException('from must be before to');
  }
  if (end.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    throw new BadRequestException('to must not be in the future');
  }
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw new BadRequestException(
      `A range can cover at most ${MAX_RANGE_DAYS} days`,
    );
  }
  return { start, end: end > now ? now : end };
}

// Postgres's statement timeout (57014), or Prisma giving up on the
// transaction (P2028).
export function isQueryTimeout(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2028'
  ) {
    return true;
  }
  const text =
    error instanceof Error ? `${error.message} ${JSON.stringify(error)}` : '';
  return text.includes('57014') || text.includes('statement timeout');
}

// Both metrics routes: the snapshot, or a custom range computed live.
export async function metricsFor(
  query: MasterMetricsRangeQuery,
): Promise<MasterMetricsResponse | MasterMetricsRangeResponse> {
  if (!isCustomRange(query)) {
    return readMasterMetrics();
  }
  const now = new Date();
  const range = parseRange(query, now);
  try {
    return { generatedAt: now, range: await rangeMetrics(range, now) };
  } catch (error) {
    if (isQueryTimeout(error)) {
      logger.warn('A custom metrics range took too long and was stopped');
      throw new ServiceUnavailableException(
        'This range took too long. Try a shorter one.',
      );
    }
    throw error;
  }
}
