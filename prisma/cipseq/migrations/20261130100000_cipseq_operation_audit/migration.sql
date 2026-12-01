-- Operation audit (GATEWAY_OPERATION_AUDIT.md): the engine sends its own
-- requestId and what it protects with each envelope fetch, then reports the
-- result, which updates the delivery row. Nothing wrote the engine-reported
-- placeholder columns before this, so the enum changes find no data to convert.

-- CryptoDataKind: drop OTHER
CREATE TYPE "CryptoDataKind_new" AS ENUM ('TEXT', 'FILE', 'STREAM');
ALTER TABLE "envelopeDelivery" ALTER COLUMN "dataKind" TYPE "CryptoDataKind_new" USING ("dataKind"::text::"CryptoDataKind_new");
ALTER TYPE "CryptoDataKind" RENAME TO "CryptoDataKind_old";
ALTER TYPE "CryptoDataKind_new" RENAME TO "CryptoDataKind";
DROP TYPE "CryptoDataKind_old";

-- CryptoOutcome: SUCCESS becomes SUCCEEDED, and PENDING until the result arrives
CREATE TYPE "CryptoOutcome_new" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');
ALTER TABLE "envelopeDelivery" ALTER COLUMN "outcome" TYPE "CryptoOutcome_new" USING ("outcome"::text::"CryptoOutcome_new");
ALTER TYPE "CryptoOutcome" RENAME TO "CryptoOutcome_old";
ALTER TYPE "CryptoOutcome_new" RENAME TO "CryptoOutcome";
DROP TYPE "CryptoOutcome_old";

-- The last engine version each device reported
ALTER TABLE "device" ADD COLUMN "engineVersion" TEXT;

ALTER TABLE "envelopeDelivery" RENAME COLUMN "occurredAt" TO "completedAt";

-- The engine never sends a file name or a free-text reason
ALTER TABLE "envelopeDelivery"
  DROP COLUMN "errorReason",
  DROP COLUMN "fileNameHash";

ALTER TABLE "envelopeDelivery"
  ADD COLUMN "itemHash" TEXT,
  ADD COLUMN "requestedAt" TIMESTAMP(3),
  ADD COLUMN "reportedAt" TIMESTAMP(3);

CREATE INDEX "envelopeDelivery_itemHash_idx" ON "envelopeDelivery"("itemHash");

-- Each row is updated once, when its result arrives. Room on each page lets
-- Postgres write that update without touching the indexes (a HOT update), and
-- vacuuming more often clears the old row versions steadily. Applies to new pages.
ALTER TABLE "envelopeDelivery" SET (fillfactor = 90, autovacuum_vacuum_scale_factor = 0.02);
