-- CreateTable
CREATE TABLE "termsVersion" (
    "id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "contentSha256" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedByKeyId" TEXT NOT NULL,

    CONSTRAINT "termsVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "termsAcceptance" (
    "userId" TEXT NOT NULL,
    "termsVersionId" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ipAddress" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "termsAcceptance_pkey" PRIMARY KEY ("userId","termsVersionId")
);

-- CreateIndex
CREATE UNIQUE INDEX "termsVersion_version_key" ON "termsVersion"("version");

-- CreateIndex
CREATE INDEX "termsVersion_publishedAt_idx" ON "termsVersion"("publishedAt");

-- CreateIndex
CREATE INDEX "termsAcceptance_termsVersionId_idx" ON "termsAcceptance"("termsVersionId");

-- AddForeignKey
ALTER TABLE "termsAcceptance" ADD CONSTRAINT "termsAcceptance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "termsAcceptance" ADD CONSTRAINT "termsAcceptance_termsVersionId_fkey" FOREIGN KEY ("termsVersionId") REFERENCES "termsVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
