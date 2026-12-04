-- CreateEnum
CREATE TYPE "AccessRefusalReason" AS ENUM ('NOT_APPROVED_FOR_GROUP', 'DEVICE_REMOVED', 'DEVICE_LOST');

-- AlterTable
ALTER TABLE "device" ADD COLUMN     "lostAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "accessRefusal" (
    "id" UUID NOT NULL,
    "reason" "AccessRefusalReason" NOT NULL,
    "userId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "groupId" UUID,
    "projectId" UUID,
    "operation" "CryptoOperation",
    "itemHash" TEXT,
    "certificateSerial" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accessRefusal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accessRefusalNotice" (
    "id" UUID NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "reason" "AccessRefusalReason" NOT NULL,
    "deviceId" TEXT NOT NULL,
    "groupId" UUID,
    "projectId" UUID,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),

    CONSTRAINT "accessRefusalNotice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deviceFormerGroup" (
    "deviceId" TEXT NOT NULL,
    "groupId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "keyVersion" INTEGER,
    "rotationDismissedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deviceFormerGroup_pkey" PRIMARY KEY ("deviceId","groupId")
);

-- CreateIndex
CREATE INDEX "accessRefusal_groupId_createdAt_idx" ON "accessRefusal"("groupId", "createdAt");

-- CreateIndex
CREATE INDEX "accessRefusal_deviceId_createdAt_idx" ON "accessRefusal"("deviceId", "createdAt");

-- CreateIndex
CREATE INDEX "accessRefusal_itemHash_idx" ON "accessRefusal"("itemHash");

-- CreateIndex
CREATE INDEX "accessRefusalNotice_recipientUserId_dismissedAt_idx" ON "accessRefusalNotice"("recipientUserId", "dismissedAt");

-- CreateIndex
CREATE INDEX "accessRefusalNotice_groupId_idx" ON "accessRefusalNotice"("groupId");

-- CreateIndex
CREATE INDEX "deviceFormerGroup_groupId_idx" ON "deviceFormerGroup"("groupId");

-- AddForeignKey
ALTER TABLE "accessRefusal" ADD CONSTRAINT "accessRefusal_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessRefusal" ADD CONSTRAINT "accessRefusal_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "group"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessRefusal" ADD CONSTRAINT "accessRefusal_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessRefusalNotice" ADD CONSTRAINT "accessRefusalNotice_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accessRefusalNotice" ADD CONSTRAINT "accessRefusalNotice_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "group"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deviceFormerGroup" ADD CONSTRAINT "deviceFormerGroup_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deviceFormerGroup" ADD CONSTRAINT "deviceFormerGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written (the schema can't express it): one open notice per recipient,
-- device and group. A notice with no group (the owner's) counts as one group.
CREATE UNIQUE INDEX "accessRefusalNotice_open_key" ON "accessRefusalNotice" ("recipientUserId", "deviceId", COALESCE("groupId", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "dismissedAt" IS NULL;
