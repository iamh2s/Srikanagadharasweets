-- CreateEnum
CREATE TYPE "OrderPaymentState" AS ENUM ('UNPAID', 'PAID', 'PAYMENT_REVIEW');

-- CreateEnum
CREATE TYPE "CommercePaymentState" AS ENUM ('CREATING', 'PENDING', 'CAPTURED', 'REVIEW');

-- AlterTable
ALTER TABLE "CommerceOrder" ADD COLUMN     "paidAt" TIMESTAMPTZ(3),
ADD COLUMN     "paymentState" "OrderPaymentState" NOT NULL DEFAULT 'UNPAID';

-- CreateTable
CREATE TABLE "CommercePayment" (
    "orderId" UUID NOT NULL,
    "providerOrderId" VARCHAR(80),
    "providerPaymentId" VARCHAR(80),
    "state" "CommercePaymentState" NOT NULL DEFAULT 'CREATING',
    "reviewReason" VARCHAR(32),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verifiedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CommercePayment_pkey" PRIMARY KEY ("orderId")
);

-- CreateTable
CREATE TABLE "CommercePaymentEvent" (
    "eventId" VARCHAR(100) NOT NULL,
    "paymentId" UUID NOT NULL,
    "payloadHash" CHAR(64) NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommercePaymentEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommercePayment_providerOrderId_key" ON "CommercePayment"("providerOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "CommercePayment_providerPaymentId_key" ON "CommercePayment"("providerPaymentId");

-- CreateIndex
CREATE INDEX "CommercePaymentEvent_paymentId_idx" ON "CommercePaymentEvent"("paymentId");

-- AddForeignKey
ALTER TABLE "CommercePayment" ADD CONSTRAINT "CommercePayment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommercePaymentEvent" ADD CONSTRAINT "CommercePaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "CommercePayment"("orderId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_paid_timestamp"
    CHECK (("paymentState" = 'PAID') = ("paidAt" IS NOT NULL));
ALTER TABLE "CommercePayment" ADD CONSTRAINT "CommercePayment_provider_binding"
    CHECK ("state" = 'CREATING' OR "providerOrderId" IS NOT NULL);
ALTER TABLE "CommercePayment" ADD CONSTRAINT "CommercePayment_verified_capture"
    CHECK ("state" NOT IN ('CAPTURED', 'REVIEW') OR ("providerPaymentId" IS NOT NULL AND "verifiedAt" IS NOT NULL));
