-- CreateEnum
CREATE TYPE "BillingAccountType" AS ENUM ('INDIVIDUAL', 'COMPANY');

-- CreateEnum
CREATE TYPE "BillingCollection" AS ENUM ('AUTOPAY', 'INVOICE');

-- CreateEnum
CREATE TYPE "BillingInvoiceKind" AS ENUM ('SUBSCRIPTION_CHARGE', 'PERIOD', 'SEATS');

-- CreateEnum
CREATE TYPE "SeatChangeEffect" AS ENUM ('NOW', 'NEXT_PERIOD');

-- AlterTable
ALTER TABLE "billingPlan" ADD COLUMN     "accountType" "BillingAccountType" NOT NULL DEFAULT 'INDIVIDUAL';

-- AlterTable
ALTER TABLE "billingPrice" ADD COLUMN     "collection" "BillingCollection" NOT NULL DEFAULT 'AUTOPAY',
ADD COLUMN     "forUserId" TEXT,
ALTER COLUMN "providerPlanId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN     "collection" "BillingCollection" NOT NULL DEFAULT 'AUTOPAY',
ADD COLUMN     "nextSeats" INTEGER,
ADD COLUMN     "paymentTermsDays" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "seats" INTEGER NOT NULL DEFAULT 1,
ALTER COLUMN "providerSubscriptionId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "billingInvoice" ADD COLUMN     "dueAt" TIMESTAMP(3),
ADD COLUMN     "kind" "BillingInvoiceKind" NOT NULL DEFAULT 'SUBSCRIPTION_CHARGE',
ADD COLUMN     "providerOrderId" TEXT,
ADD COLUMN     "remindedAt" TIMESTAMP(3),
ADD COLUMN     "seats" INTEGER;

-- CreateTable
CREATE TABLE "seatChange" (
    "id" UUID NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "fromSeats" INTEGER NOT NULL,
    "toSeats" INTEGER NOT NULL,
    "effective" "SeatChangeEffect" NOT NULL,
    "invoiceId" UUID,
    "requestedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "seatChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "seatChange_subscriptionId_createdAt_idx" ON "seatChange"("subscriptionId", "createdAt");

-- CreateIndex
CREATE INDEX "billingInvoice_subscriptionId_kind_status_idx" ON "billingInvoice"("subscriptionId", "kind", "status");

-- AddForeignKey
ALTER TABLE "seatChange" ADD CONSTRAINT "seatChange_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seatChange" ADD CONSTRAINT "seatChange_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "billingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written: a provider plan exactly for an AUTOPAY price, and a provider
-- subscription exactly for an AUTOPAY subscription. INVOICE ones are billed by
-- the gateway's own invoices.
ALTER TABLE "billingPrice" ADD CONSTRAINT "billingPrice_provider_plan_for_autopay" CHECK (
  ("collection" = 'AUTOPAY') = ("providerPlanId" IS NOT NULL)
);
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_provider_subscription_for_autopay" CHECK (
  ("collection" = 'AUTOPAY') = ("providerSubscriptionId" IS NOT NULL)
);

-- Hand-written: seats are at least 1, and payment terms at most a year.
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_seats_valid" CHECK (
  "seats" >= 1 AND
  ("nextSeats" IS NULL OR "nextSeats" >= 1) AND
  "paymentTermsDays" BETWEEN 0 AND 365
);
ALTER TABLE "billingInvoice" ADD CONSTRAINT "billingInvoice_seats_valid" CHECK (
  "seats" IS NULL OR "seats" >= 1
);
ALTER TABLE "seatChange" ADD CONSTRAINT "seatChange_seats_valid" CHECK (
  "fromSeats" >= 1 AND "toSeats" >= 1 AND "fromSeats" <> "toSeats"
);

-- Hand-written: a period of an INVOICE subscription has at most one live
-- invoice (issued or paid), so the renewal job can run again safely. A
-- cancelled or expired one can be issued again, such as after a seat change.
CREATE UNIQUE INDEX "billingInvoice_one_per_period" ON "billingInvoice"("subscriptionId", "periodStart")
  WHERE "kind" = 'PERIOD' AND "status" IN ('issued', 'paid');
