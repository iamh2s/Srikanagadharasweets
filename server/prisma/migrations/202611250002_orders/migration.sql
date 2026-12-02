-- CreateTable
CREATE TABLE "InventoryDay" (
    "variantId" INTEGER NOT NULL,
    "dispatchDate" DATE NOT NULL,
    "stock" INTEGER NOT NULL,

    CONSTRAINT "InventoryDay_pkey" PRIMARY KEY ("variantId","dispatchDate")
);

-- CreateTable
CREATE TABLE "CommerceOrder" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "intentHash" CHAR(64) NOT NULL,
    "dispatchDate" DATE NOT NULL,
    "deliverySlot" VARCHAR(20) NOT NULL,
    "deliveryAddress" JSONB NOT NULL,
    "subtotalPaise" INTEGER NOT NULL,
    "deliveryPaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "heldUntil" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommerceOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommerceOrderLine" (
    "orderId" UUID NOT NULL,
    "variantId" INTEGER NOT NULL,
    "sku" VARCHAR(64) NOT NULL,
    "productName" VARCHAR(120) NOT NULL,
    "weightGrams" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPricePaise" INTEGER NOT NULL,
    "lineTotalPaise" INTEGER NOT NULL,

    CONSTRAINT "CommerceOrderLine_pkey" PRIMARY KEY ("orderId","variantId")
);

-- CreateIndex
CREATE INDEX "CommerceOrder_customerId_createdAt_id_idx" ON "CommerceOrder"("customerId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "CommerceOrder_dispatchDate_heldUntil_idx" ON "CommerceOrder"("dispatchDate", "heldUntil");

-- CreateIndex
CREATE UNIQUE INDEX "CommerceOrder_customerId_idempotencyKey_key" ON "CommerceOrder"("customerId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "CommerceOrderLine_variantId_orderId_idx" ON "CommerceOrderLine"("variantId", "orderId");

-- AddForeignKey
ALTER TABLE "InventoryDay" ADD CONSTRAINT "InventoryDay_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommerceOrderLine" ADD CONSTRAINT "CommerceOrderLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommerceOrderLine" ADD CONSTRAINT "CommerceOrderLine_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "InventoryDay" ADD CONSTRAINT "InventoryDay_nonnegative_stock" CHECK ("stock" >= 0);
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_valid_totals"
    CHECK ("subtotalPaise" > 0 AND "deliveryPaise" >= 0
      AND "totalPaise" = "subtotalPaise"::bigint + "deliveryPaise");
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_valid_window"
    CHECK ("createdAt" < "heldUntil" AND "heldUntil" < "expiresAt");
ALTER TABLE "CommerceOrderLine" ADD CONSTRAINT "CommerceOrderLine_valid_totals"
    CHECK ("quantity" BETWEEN 1 AND 100 AND "weightGrams" > 0 AND "unitPricePaise" > 0
      AND "lineTotalPaise" = "quantity"::bigint * "unitPricePaise");
