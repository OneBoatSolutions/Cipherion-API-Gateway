-- Archive and permanent delete. Until now "deletedAt" on project and group was a
-- soft delete that kept the keys, which is what archiving now means, so the
-- column is renamed (not dropped and re-added) and every archived row stays
-- archived. The new "deletedAt" is a permanent delete: the keys and memberships
-- are removed, and the row stays for envelopeDelivery and the audit trail.

ALTER TABLE "project" RENAME COLUMN "deletedAt" TO "archivedAt";
ALTER INDEX "project_deletedAt_idx" RENAME TO "project_archivedAt_idx";
ALTER TABLE "project" ADD COLUMN "deletedAt" TIMESTAMP(3);
CREATE INDEX "project_deletedAt_idx" ON "project"("deletedAt");

ALTER TABLE "group" RENAME COLUMN "deletedAt" TO "archivedAt";
ALTER INDEX "group_deletedAt_idx" RENAME TO "group_archivedAt_idx";
ALTER TABLE "group" ADD COLUMN "deletedAt" TIMESTAMP(3);
CREATE INDEX "group_deletedAt_idx" ON "group"("deletedAt");

-- The device's operating system, reported at registration.
CREATE TYPE "DeviceOs" AS ENUM ('WINDOWS', 'MACOS', 'LINUX', 'ANDROID', 'IOS', 'OTHER');

ALTER TABLE "device"
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "os" "DeviceOs";
