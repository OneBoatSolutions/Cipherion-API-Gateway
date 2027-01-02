-- CreateEnum
CREATE TYPE "RefundReason" AS ENUM ('DUPLICATE', 'PAID_AFTER_END', 'NOT_ACTIVATED', 'WRONG_AMOUNT', 'GOODWILL', 'OTHER');

-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('GATEWAY', 'PROVIDER_DASHBOARD');

-- CreateEnum
CREATE TYPE "BillingAlertKind" AS ENUM ('UNSERVED_PAYMENT', 'REFUND_FAILED', 'DISPUTE');

-- CreateEnum
CREATE TYPE "BillingAlertResolution" AS ENUM ('REFUNDED', 'REACTIVATED', 'DISMISSED');

-- AlterTable
ALTER TABLE "paymentEvent" ADD COLUMN     "providerPaymentId" TEXT,
ADD COLUMN     "userId" TEXT;

-- CreateTable
CREATE TABLE "billingRefund" (
    "id" UUID NOT NULL,
    "provider" "BillingProvider" NOT NULL,
    "providerRefundId" TEXT,
    "providerPaymentId" TEXT NOT NULL,
    "invoiceId" UUID,
    "subscriptionId" UUID,
    "userId" TEXT NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" "RefundReason" NOT NULL,
    "note" TEXT,
    "source" "RefundSource" NOT NULL,
    "requestedByUserId" TEXT,
    "alertId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),

    CONSTRAINT "billingRefund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billingAlert" (
    "id" UUID NOT NULL,
    "kind" "BillingAlertKind" NOT NULL,
    "detail" TEXT NOT NULL,
    "userId" TEXT,
    "subscriptionId" UUID,
    "invoiceId" UUID,
    "providerPaymentId" TEXT,
    "subjectId" TEXT NOT NULL,
    "amountMinor" BIGINT,
    "currency" TEXT,
    "resolution" "BillingAlertResolution",
    "resolutionNote" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billingAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billingDispute" (
    "id" UUID NOT NULL,
    "provider" "BillingProvider" NOT NULL,
    "providerDisputeId" TEXT NOT NULL,
    "providerPaymentId" TEXT NOT NULL,
    "userId" TEXT,
    "invoiceId" UUID,
    "amountMinor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reasonCode" TEXT,
    "respondBy" TIMESTAMP(3),
    "providerStateAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billingDispute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billingRefund_providerRefundId_key" ON "billingRefund"("providerRefundId");

-- CreateIndex
CREATE INDEX "billingRefund_providerPaymentId_idx" ON "billingRefund"("providerPaymentId");

-- CreateIndex
CREATE INDEX "billingRefund_userId_createdAt_idx" ON "billingRefund"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "billingAlert_resolvedAt_createdAt_idx" ON "billingAlert"("resolvedAt", "createdAt");

-- CreateIndex
CREATE INDEX "billingAlert_userId_idx" ON "billingAlert"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "billingAlert_kind_subjectId_key" ON "billingAlert"("kind", "subjectId");

-- CreateIndex
CREATE UNIQUE INDEX "billingDispute_providerDisputeId_key" ON "billingDispute"("providerDisputeId");

-- CreateIndex
CREATE INDEX "billingDispute_providerPaymentId_idx" ON "billingDispute"("providerPaymentId");

-- CreateIndex
CREATE INDEX "paymentEvent_providerPaymentId_idx" ON "paymentEvent"("providerPaymentId");

-- CreateIndex
CREATE INDEX "paymentEvent_userId_receivedAt_idx" ON "paymentEvent"("userId", "receivedAt");

-- AddForeignKey
ALTER TABLE "billingRefund" ADD CONSTRAINT "billingRefund_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "billingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
