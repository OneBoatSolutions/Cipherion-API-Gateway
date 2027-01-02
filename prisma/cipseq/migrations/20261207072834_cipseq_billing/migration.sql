-- CreateEnum
CREATE TYPE "BillingProvider" AS ENUM ('RAZORPAY');

-- CreateEnum
CREATE TYPE "BillingPeriod" AS ENUM ('MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('CREATED', 'AUTHENTICATED', 'ACTIVE', 'PENDING', 'HALTED', 'PAUSED', 'CANCELLED', 'COMPLETED', 'EXPIRED');

-- CreateTable
CREATE TABLE "billingPlan" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "maxProjects" INTEGER,
    "maxGroupsPerProject" INTEGER,
    "maxPeoplePerGroup" INTEGER,
    "maxDevices" INTEGER,
    "maxEncryptionsPerMonth" INTEGER,
    "maxDecryptionsPerMonth" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billingPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billingPrice" (
    "id" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "period" "BillingPeriod" NOT NULL,
    "currency" TEXT NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "provider" "BillingProvider" NOT NULL,
    "providerPlanId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billingPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billingCustomer" (
    "userId" TEXT NOT NULL,
    "provider" "BillingProvider" NOT NULL,
    "providerCustomerId" TEXT NOT NULL,
    "gstin" TEXT,
    "billingState" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billingCustomer_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "subscription" (
    "id" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "priceId" UUID NOT NULL,
    "provider" "BillingProvider" NOT NULL,
    "providerSubscriptionId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'CREATED',
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "cancelledAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "providerStateAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billingInvoice" (
    "id" UUID NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "providerInvoiceId" TEXT NOT NULL,
    "providerPaymentId" TEXT,
    "amountMinor" BIGINT NOT NULL,
    "taxMinor" BIGINT,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "invoiceUrl" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billingInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paymentEvent" (
    "provider" "BillingProvider" NOT NULL,
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "paymentEvent_pkey" PRIMARY KEY ("provider","eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "billingPlan_code_key" ON "billingPlan"("code");

-- CreateIndex
CREATE UNIQUE INDEX "billingPrice_providerPlanId_key" ON "billingPrice"("providerPlanId");

-- CreateIndex
CREATE INDEX "billingPrice_planId_idx" ON "billingPrice"("planId");

-- CreateIndex
CREATE UNIQUE INDEX "billingCustomer_providerCustomerId_key" ON "billingCustomer"("providerCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_providerSubscriptionId_key" ON "subscription"("providerSubscriptionId");

-- CreateIndex
CREATE INDEX "subscription_userId_status_idx" ON "subscription"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "billingInvoice_providerInvoiceId_key" ON "billingInvoice"("providerInvoiceId");

-- CreateIndex
CREATE INDEX "billingInvoice_userId_createdAt_idx" ON "billingInvoice"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "paymentEvent_receivedAt_idx" ON "paymentEvent"("receivedAt");

-- AddForeignKey
ALTER TABLE "billingPrice" ADD CONSTRAINT "billingPrice_planId_fkey" FOREIGN KEY ("planId") REFERENCES "billingPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_priceId_fkey" FOREIGN KEY ("priceId") REFERENCES "billingPrice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billingInvoice" ADD CONSTRAINT "billingInvoice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written: one live subscription per user. A finished or halted one
-- doesn't count, so the user can subscribe again.
CREATE UNIQUE INDEX "subscription_one_live_per_user" ON "subscription"("userId")
  WHERE "status" IN ('CREATED', 'AUTHENTICATED', 'ACTIVE', 'PENDING');

-- Hand-written: limits are counts, and a price is never free or negative.
ALTER TABLE "billingPlan" ADD CONSTRAINT "billingPlan_limits_not_negative" CHECK (
  COALESCE("maxProjects", 0) >= 0 AND
  COALESCE("maxGroupsPerProject", 0) >= 0 AND
  COALESCE("maxPeoplePerGroup", 0) >= 0 AND
  COALESCE("maxDevices", 0) >= 0 AND
  COALESCE("maxEncryptionsPerMonth", 0) >= 0 AND
  COALESCE("maxDecryptionsPerMonth", 0) >= 0
);
ALTER TABLE "billingPrice" ADD CONSTRAINT "billingPrice_amount_positive" CHECK ("amountMinor" > 0);
