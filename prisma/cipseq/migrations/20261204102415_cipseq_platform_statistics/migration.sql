-- CreateEnum
CREATE TYPE "RequestListener" AS ENUM ('MAIN', 'ENGINE');

-- CreateTable
CREATE TABLE "adminApiKey" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" TEXT,

    CONSTRAINT "adminApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "apiRequestStat" (
    "hour" TIMESTAMP(3) NOT NULL,
    "listener" "RequestListener" NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "count" BIGINT NOT NULL DEFAULT 0,
    "totalMs" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "apiRequestStat_pkey" PRIMARY KEY ("hour","listener","method","route","status")
);

-- CreateIndex
CREATE UNIQUE INDEX "adminApiKey_keyHash_key" ON "adminApiKey"("keyHash");
