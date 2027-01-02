-- CreateEnum
CREATE TYPE "RotationReason" AS ENUM ('MEMBER_REMOVED', 'MEMBER_LEFT', 'DEVICE_REVOKED', 'DEVICE_DELETED');

-- CreateTable
CREATE TABLE "keyRotationRecommendation" (
    "groupId" UUID NOT NULL,
    "deviceId" TEXT NOT NULL,
    "projectId" UUID NOT NULL,
    "reason" "RotationReason" NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "revokedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dismissedAt" TIMESTAMP(3),

    CONSTRAINT "keyRotationRecommendation_pkey" PRIMARY KEY ("groupId","deviceId")
);

-- CreateIndex
CREATE INDEX "keyRotationRecommendation_projectId_dismissedAt_idx" ON "keyRotationRecommendation"("projectId", "dismissedAt");

-- CreateIndex
CREATE INDEX "keyRotationRecommendation_deviceId_idx" ON "keyRotationRecommendation"("deviceId");

-- AddForeignKey
ALTER TABLE "keyRotationRecommendation" ADD CONSTRAINT "keyRotationRecommendation_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "keyRotationRecommendation" ADD CONSTRAINT "keyRotationRecommendation_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
