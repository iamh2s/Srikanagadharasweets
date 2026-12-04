# PostgreSQL foundation schema

The order pilot adds `InventoryDay`, `CommerceOrder`, and `CommerceOrderLine`. Stock is keyed by variant and dispatch date. Creating an order locks the requested inventory rows in variant order, counts unexpired holds, and then inserts the order and line snapshots in the same transaction. Holds stop counting at expiry. `CommercePayment` and `CommercePaymentEvent` record provider bindings and deduplicated webhook deliveries. Matching captures lock the order and the same sorted inventory rows, consume stock and mark the order paid atomically. Paid orders then stop counting as reservations.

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
