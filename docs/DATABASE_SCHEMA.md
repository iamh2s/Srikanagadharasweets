# PostgreSQL foundation schema

The order pilot adds `InventoryDay`, `CommerceOrder`, and `CommerceOrderLine`. Stock is keyed by variant and dispatch date. Creating an order locks the requested inventory rows in variant order, counts unexpired holds, and then inserts the order and line snapshots in the same transaction. Holds stop counting at expiry. `CommercePayment` and `CommercePaymentEvent` record provider bindings and deduplicated webhook deliveries. Matching captures lock the order and the same sorted inventory rows, consume stock and mark the order paid atomically. Paid orders then stop counting as reservations.

`CommercePayment.nextReconcileAt` has two meanings, by state. On a `CREATING` row with no provider order ID it is the 30-second creation lease: only its holder may create the Razorpay order, and it is set and compared on the database clock. On a `PENDING` row it is when the reconciler next checks Razorpay. Binding a provider order writes the first reconcile time in the same update, and the reconciler reads only `PENDING` rows with a provider order ID, so every query on the column must filter on state too. The PostgreSQL claim is one `UPDATE … RETURNING` with a `::uuid` cast and an `interval`. The MySQL port needs its own form of this claim, as for the refund `checkingUntil` claim: an `UPDATE` with `NOW(3) + INTERVAL 30 SECOND`, a check that exactly one row changed, then a `SELECT` of the new value.

`AnnouncementBar` holds the admin-edited messages of the bar above the storefront nav (docs/announcement-bar-spec.md). It has at most one row, `id` 1, enforced by a CHECK: the ordered `messages` as JSON, `version` (positive), `updatedAt` and `updatedBy` (the admin uid, never returned publicly). With no row, the storefront shows `defaultAnnouncements` from `shared/announcements.ts`. A first save inserts version 1, and a racing first save hits the primary key. A later save updates only the row with the version the admin loaded and bumps it, so a stale save changes no row. Both are answered with 409, and each save writes an audit event in the same transaction. The migration only adds the table, so earlier code runs unchanged on the new schema.

`DeliveryZone` holds the five delivery zones of docs/delivery-charges-spec.md: `local`, `tamil-nadu`, `south`, `india` and `far`, seeded closed by the migration. Each row has `chargePaise` (null means closed, else 0–500000), `minDays` and `maxDays` (both null or 0 ≤ min ≤ max ≤ 30, always null for `local`), `version`, `updatedAt` and `updatedBy` (the admin uid, never returned). CHECKs enforce the known ids and these rules. An admin save updates only the row with the version the admin loaded and writes an audit event in the same transaction. Order creation reads the zone row `FOR SHARE` inside its transaction, so a concurrent admin save waits for the order to commit. `CommerceOrder` keeps a snapshot of what the buyer was shown: `deliveryZone`, `deliveryMinDays` and `deliveryMaxDays`, all nullable, so earlier orders and earlier code are unaffected.

`Coupon` holds the admin's coupon codes (docs/coupon-codes-spec.md, migration `20261212000100_coupons`): `code` (primary key, `VARCHAR(20)`, 3–20 capitals or digits by CHECK), `percentOff` (`SMALLINT`, 1–90), `active`, `version` (positive), `createdAt`, `updatedAt` and `updatedBy` (the admin uid, never returned). Nothing references it. `CommerceOrder` keeps its own copy in `couponCode`, `couponPercent` and `discountPaise` (default 0), so a code can be changed or deleted without touching placed orders. `CommerceOrder_valid_totals_v2` replaces `CommerceOrder_valid_totals`: `totalPaise = subtotalPaise − discountPaise + deliveryPaise`, with `0 ≤ discountPaise < subtotalPaise`. `CommerceOrder_coupon_snapshot` allows either no coupon with a 0 discount, or a code and a percent whose discount is `subtotalPaise − round(subtotalPaise × (100 − couponPercent) / 100)`. Order creation reads the code `FOR SHARE` inside the order transaction. The migration is one BEGIN/COMMIT; older orders get a 0 discount and pass both CHECKs.

`CommerceOrder.cancelRefundPaise` (nullable `INTEGER`, docs/cancel-and-code-owners-spec.md, migration `20261229000100_cancel_refund`, additive) is set when an admin cancels a paid order: the total that goes back, part refunds from before the cancel included. The CHECK `CommerceOrder_cancel_refund` allows it only with `cancelledAt`, from 0 to `totalPaise`. The refund row a cancel makes has `createdAt` equal to `cancelledAt`, which is how a repeated cancel finds its first answer. What the shop keeps is counted and never stored. The same migration adds `CommerceOrder.deliveryRefundedAt` (nullable `TIMESTAMPTZ(3)`), when an admin noted that a paid courier charge was refunded in Razorpay's dashboard; the CHECK `CommerceOrder_delivery_refunded` allows it only on a `PAID` charge. Every refund locks the order row before the payment row, the order captures use, so a refund, a cancel, a capture and "Mark as sent" follow one another.

Customer data deletion (docs/customer-data-deletion-spec.md, migration `20261214000100_customer_erasure`, one BEGIN/COMMIT, additive):
- `Customer.erasedAt` (nullable `TIMESTAMPTZ(3)`). An erased customer keeps its row for its orders: name, email, phone and `checkoutDetails` null, `status` DISABLED, `firebaseUid` `erased:<id>`, and its `CustomerAddress` rows deleted.
- `CustomerErasure`: one row per erasure, with `idempotencyKey` (UNIQUE), `requestHash`, `createdBy` (the admin uid, never returned), the three result counts, `erasedIds` (JSON lists of customer, enquiry and order UUIDs only), `followUpState` (CHECK: PENDING, DONE or FAILED), `attempts`, `nextAttemptAt` and `completedAt`. Indexes on `(followUpState, nextAttemptAt)` for the sweep and on `createdAt` for the daily cap. No identifier, contact detail or hash of one is stored.
- `CustomerErasureAccount`: one row per erased customer, primary key `(erasureId, customerId)`. `firebaseUid` is kept only until the follow-up is DONE, then set to null in the same transaction. It has a plain index, which the sign-in guard reads. Both foreign keys are `ON DELETE RESTRICT`.
- `CustomerErasureGate`: one row, `id` 1 by CHECK, seeded by the migration and never updated. Every erasure locks it `FOR UPDATE` first, so erasures run one at a time and the daily count can't race.
- An erased order's `deliveryAddress` becomes `{"erased":true,"state","pincode"}`. Its `adminNote` (on the buyer's erasure) and `trackingNumber` become null, and `courierName` and `dispatchedAt` stay. From ₹50,000 (`totalPaise ≥ 5000000`), `deliveryAddress.invoice` keeps `delivery` (street, city, state, pincode) and, on the buyer's erasure, `buyer` (name and address).
- `CommerceNotification_last_error_v2` replaces `CommerceNotification_last_error`, adding `ERASED`.
- `DeliveryQuote_link_when_live_v2` replaces `DeliveryQuote_link_when_live`: a live quote needs its `linkId`, but its `shortUrl` may be null, which is how an erased order's pay link is cleared.
- Each new CHECK is added before the old one is dropped.
- The Redis set `sks:erasure:ledger` repeats the erased ids outside the database. At startup the API re-applies it before it serves anything, so a database restore can't bring erased data back (docs/migration-recovery.md).

`Category.imageObjectKey` (nullable `VARCHAR(512)`, migration `20261210000100_category_image`) holds an admin-set Cloudinary picture URL; null means the shop shows the built-in or default picture (docs/category-management-spec.md). Deleting a category sets `active` to false and keeps the row and its picture, so adding the same name again restores both. Category name checks count active rows only. The migration only adds the column, so earlier code runs unchanged on the new schema. The MySQL line adds the same column in its own migration.

Run `npm run test:orders:postgres` with `SKS_ORDER_TEST_DATABASE_URL` pointing to a freshly migrated disposable loopback database named `sks_order_test_<suffix>`. The test inserts fictional customers and products, races two orders for the last unit, and checks expiry, ownership and retry behavior.

Pending payment attempts carry a next-check time and an attempt counter. The reconciliation migration backfills the schedule for already-bound pending Razorpay payments. Workers claim and reschedule due rows in one PostgreSQL statement using `FOR UPDATE SKIP LOCKED`. The capture transaction remains the authority on stock and fulfilment.

The initial Prisma migration defines `Customer`, `Administrator`, `CustomerAddress`, `Category`, `Product`, `ProductVariant` and `ProductMedia`. Firebase UIDs, slugs and SKUs have unique constraints. The administrator table permits a single row with ID 1 and role `SUPER_ADMIN`. This migration creates the slot without provisioning an identity. Customers can have at most one default address.

Variant prices are positive integer paise. Product variants and images reference product IDs. Media records contain object keys and display order. Use additive migrations after this baseline. Extend the schema for checkout, orders, payments, stock movements, privacy and notifications in their respective phases.

The PostgreSQL schema starts empty. SQLite import is an explicit command. It preserves product IDs, slugs, SKUs, prices, archives and bestseller flags. The import checks existing destination rows on reruns and rolls back on conflicts. It advances the product sequence after preserving IDs. It copies product records and media references. Preview carts, payment attempts, audit records and image bytes remain in the source copy.

## Disposable catalog import

1. Take a consistent SQLite backup and use the backup path as the source. Run the Prisma migration against the disposable foundation database.
2. Build the API, then run a read-only inventory of the source:

   ```powershell
   npm run db:import-catalog -- --source "path/to/catalog-copy.sqlite"
   ```

3. For uploaded or otherwise unresolved photos, copy the image bytes to approved public object storage and verify content checksums. Supply `--media-map "path/to/media-map.json"` with a JSON object mapping each old image URL to its public HTTPS file URL. Bundled `/products/...` image paths can be retained.
4. Re-run the report. To write the verified rows, load the disposable configuration and add `--apply`:

   ```powershell
   node --env-file=.env.foundation server/dist/server/importCatalog.js --source "path/to/catalog-copy.sqlite" --apply
   ```

   The command only accepts PostgreSQL at `127.0.0.1:55433/sks_foundation` for apply. When needed, pass the same `--media-map` to apply.
5. Set `CATALOG_SOURCE=postgres` in foundation mode. Verify public categories, listings, product details, prices and archived exclusions before planning any production cutover.
