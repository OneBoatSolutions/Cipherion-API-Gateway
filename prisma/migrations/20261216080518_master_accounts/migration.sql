-- CreateTable
CREATE TABLE "masterAccount" (
    "email" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "addedByUserId" TEXT,

    CONSTRAINT "masterAccount_pkey" PRIMARY KEY ("email")
);
