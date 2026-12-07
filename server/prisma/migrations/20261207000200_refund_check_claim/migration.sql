-- One caller at a time checks a refund with Razorpay; the lease is set and read with the database clock.
ALTER TABLE "CommerceRefund" ADD COLUMN "checkingUntil" TIMESTAMPTZ(3);
