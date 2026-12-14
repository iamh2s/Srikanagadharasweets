# Spec: Coupon codes — V1

Status: approved V1 (12 Dec 2026, by master under the owner's standing delegation; the choices are in Decisions).
Security review: PASS (auditor, 12 Dec), signed off for the build. Folded in below:
- its Lows C1, C2 and C4, and its Medium C3, which drops the IP backstop;
- its notes C-a, C-b and C-c.

C-d is advice for the owner, and C-e's Firebase check is on the pre-payments list.
Release 17, built on R16 (`codex/delivery-quotes`, spec `docs/delivery-quotes-spec.md` b5479c9).
Code branch: `codex/coupons`, cut from R16's server SHA once that passes review. Merge main in later; never rebase.

## Objective

The owner's request (12 Dec): "the coupon code should be handle by admin only … 2 input box should been showen:
coupon code and discount %".

- Admins create coupon codes in the admin area with two boxes, **Coupon code** and **Discount %**. They can also list,
  change, turn off or on, and delete them.
- A shopper types a code at checkout. The server checks it and takes that percent off the sweets subtotal. The shopper
  sees the discount and the new total before paying.
- Only the server computes the discount and every total. The browser never sends an amount, and no real coupon code
  lives in the shop's code.

Users: shoppers who got a code from the shop (festivals, regular customers), and admins, who make and retire codes.

## Rules

- **Codes:** 3 to 20 characters, each a letter A–Z or a digit 0–9, with no spaces. Case doesn't matter: the server
  stores and compares codes in capitals, so `diwali10` is `DIWALI10`.
- **Discount:** a whole percent from 1 to 90, the same cap as special offers (`SpecialOffer_discount_check`).
- **What it applies to:** the sweets subtotal only, which is every line including combo offers. It never applies to the
  delivery charge. One code per order.
- **Rounding**, the same as special offers (`foundationSpecialOffers.ts:45`):
  `sweetsAfter = Math.round(subtotalPaise * (100 - percentOff) / 100)` and `discountPaise = subtotalPaise - sweetsAfter`.
  If `sweetsAfter` is below 100 paise, the code is refused for that order, because Razorpay's minimum is ₹1.
- **Snapshot:** the order keeps a copy (`couponCode`, `couponPercent`, `discountPaise`). Changing or deleting the
  coupon later never changes an order already placed.
- **Refusals:** an unknown code, a turned-off code, a deleted code, and a code refused by the ₹1 rule all get the same
  answer: 409 `COUPON_INVALID`, "This coupon code doesn't work for this order."
- **Who manages codes:** any admin who passes `adminOnly`, as with prices and delivery charges. Shoppers never see the
  list of codes.
- **Limit:** at most 100 codes.

## Data

New table `Coupon` (Postgres; the MySQL twin mirrors it):

| Column | Type | Rule |
| --- | --- | --- |
| `code` | VARCHAR(20), primary key | CHECK `^[A-Z0-9]{3,20}$` |
| `percentOff` | SMALLINT | CHECK 1–90 |
| `active` | BOOLEAN, default true | |
| `version` | INTEGER, default 1 | +1 on every change |
| `createdAt`, `updatedAt` | TIMESTAMP(3) | |
| `updatedBy` | as `DeliveryZone.updatedBy` | admin-only, never public |

New `CommerceOrder` columns:
- `couponCode` VARCHAR(20) NULL;
- `couponPercent` SMALLINT NULL;
- `discountPaise` INTEGER NOT NULL DEFAULT 0.

There is no foreign key to `Coupon`, because the order holds a copy.

The same migration replaces `CommerceOrder_valid_totals`. On both engines it first adds the new CHECK, then drops the
old one, so orders are never left without a totals CHECK (C1). Old orders pass both, because their discount is 0.

```sql
CONSTRAINT "CommerceOrder_valid_totals_v2"
CHECK ("subtotalPaise" > 0 AND "deliveryPaise" >= 0 AND "discountPaise" >= 0
  AND "discountPaise" < "subtotalPaise"
  AND "totalPaise" = "subtotalPaise"::bigint - "discountPaise" + "deliveryPaise")
```

It also adds `CommerceOrder_coupon_snapshot`, which allows only two shapes:
- no coupon: `couponCode` and `couponPercent` are null, and `discountPaise` is 0;
- a coupon: `couponCode` follows the code rule, `couponPercent` is 1–90, and the amount matches its own percent (C-b).

The CHECK must be NULL-safe (C4). A CHECK that comes out NULL counts as passed on all three engines, so the coupon
branch is guarded with `IS NOT NULL`:

```sql
CONSTRAINT "CommerceOrder_coupon_snapshot" CHECK (
  ("couponCode" IS NULL AND "couponPercent" IS NULL AND "discountPaise" = 0)
  OR ("couponCode" IS NOT NULL AND "couponPercent" IS NOT NULL
      AND "couponCode" ~ '^[A-Z0-9]{3,20}$' AND "couponPercent" BETWEEN 1 AND 90
      AND "discountPaise" = "subtotalPaise" - round("subtotalPaise"::numeric * (100 - "couponPercent") / 100)))
```

- The twin uses `REGEXP` and `ROUND(… / 100)`, with `utf8mb4_bin` on the column.
- Postgres `round` on numeric and MySQL `ROUND` on exact values both round half away from zero, as `Math.round` does
  for these positive values. The auditor checked this on Postgres 17, MySQL 8.0.46 and MariaDB 10.11.20, half-way cases
  included.
- A path that writes a discount that doesn't match its percent fails closed.

Lines keep their full prices. The line CHECK (`lineTotalPaise = quantity * unitPricePaise`) is unchanged.

**Migration** `<timestamp after R16's>_coupons`:
- One BEGIN/COMMIT, additive. Existing orders get `discountPaise` 0 and pass the new CHECK.
- Its repair line takes R16's N3 form:
  - it takes lock 72707369 first;
  - then `to_regclass('public."Coupon"')` decides: if the table is there, mark the attempt finished; if not, mark it
    rolled back.
- Rehearse the repair line in three cases: committed but not recorded, failed before COMMIT, and a healthy no-op.
- The line, rehearsed on 12 Dec and again on 14 Dec (copied out of this file; the one-`$` line it replaced is a syntax
  error and changes nothing) on throwaway Postgres 17 databases at R16's migrations, each holding a paid order and an
  order waiting for its delivery charge:

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($q$public."Coupon"$q$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261212000100_coupons$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261212000100_coupons$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - Failed before COMMIT (a forced error in the last statement): only the failed row is left, with no `Coupon` table and
    the old totals CHECK still in place. Starts stop at P3009 until the line marks the attempt rolled back. Then
    `npm run db:migrate` applies it, and the line run again changes nothing.
  - Committed but never recorded finished: the line waits for Prisma's lock, held for 4 s by another session, then
    marks the attempt finished. Deploy then has nothing left to apply.
  - Healthy: the line changes nothing. R16's orders have no coupon and a 0 discount, and Postgres validated both new
    CHECKs on them. 15 bad rows are each refused by their own constraint, and 5 good rows are accepted.

**MySQL twin** (on the MySQL line):
- `Coupon.code` and `CommerceOrder.couponCode` both use `utf8mb4_bin` (C-c). The primary key and both `REGEXP` CHECKs
  are then case-sensitive on MySQL 8.0 and MariaDB 10.11, as on Postgres.
- The totals CHECK is replaced in the same order: add `_v2`, then drop the old one.
- **BEGIN/COMMIT isn't atomic on MySQL or MariaDB**, because every DDL statement commits on its own (C1). So the repair
  notes can't decide on one object:
  - under `GET_LOCK('prisma_migrate', …)`, read `information_schema.COLUMNS` and `information_schema.CHECK_CONSTRAINTS`
    for each object: the table, the three columns, the old and new totals CHECKs and the snapshot CHECK;
  - run only the statements for what's missing, then mark the attempt finished. Don't use `IF [NOT] EXISTS` on columns
    or constraints: MySQL 8.0 rejects them as syntax errors (only MariaDB accepts them). `CREATE TABLE IF NOT EXISTS`
    works on both;
  - rehearse a half-applied case as well as the three Postgres cases.

## Server

### Orders (`server/infrastructure/customerOrders.ts`)

- **Input:** `orderInput` (strict) gets an optional `couponCode`: a string of 3–20 letters or digits, which the server
  turns into capitals. Anything else is the usual 400 `INVALID_INPUT`. A body carrying `discountPaise`, `couponPercent`,
  `subtotalPaise` or `totalPaise` is still a 400.
- **Idempotency:** the intent hash (:67) includes the **capitalised** `couponCode`, and only when one is present, as
  `whatsappOptIn` does.
  - Orders without a code therefore keep their hash.
  - A retry that types `diwali10` for `DIWALI10` replays the order (C-a).
  - The same key with a different code is 409 `ORDER_CHANGED`.
- **Reading the coupon:** in the order transaction, after the stock lock and the zone read, read the coupon row
  `FOR SHARE` (`LOCK IN SHARE MODE` on MySQL). If it's missing or inactive, or the ₹1 rule fails, answer 409
  `COUPON_INVALID` and write no order, hold or payment row.
- **One function for the amounts:**
  `orderAmounts(subtotalPaise, percentOff | null, deliveryPaise | null)` returns `{ discountPaise, totalPaise }`.
  - Fixed-charge orders: `total = subtotal − discount + delivery`.
  - R16 quote orders: `total = subtotal − discount` while AWAITING_QUOTE, then `subtotal − discount + delivery` once
    quoted (R16 §3 step 1.7).
  - The order write, the quote and every amount check use this function. That includes the R16 `DeliveryQuote` row's
    `totalPaise` (R16 step 7), which the link amount and the webhook check read.
- **Percent changes:** if an admin changes the percent between two tries, the order uses the percent read in its own
  transaction. The order response shows it before payment.
- **Limit on wrong codes:**
  - A limiter on `POST /orders` covers requests that carry a `couponCode`. It allows 10 failed requests per 15 minutes
    for each signed-in customer.
  - It uses express-rate-limit with `skipSuccessfulRequests` and `passOnStoreError: false` (as the API limiter at
    app.ts:197). It is keyed by `res.locals.customerUid`, with the Redis store `sks:rate:coupons:` in production.
  - **Mount order (C2):** the limiter runs **after** `customerOnly` and **after** `json()`, because its `skip` reads
    `req.body.couponCode` and its key reads `res.locals.customerUid`. The repo's two existing limiters run before
    `json()` (inquiries.ts:92, adminSession.ts:87). A copy of that pattern would see no body, skip every request and
    limit nothing.
  - **No IP backstop (C3).** A per-IP limit waits for the origin lock (auditor SK-1). Throwaway accounts are handled by
    the Firebase console check on the pre-payments list.
  - Over the limit: 429 `COUPON_TRIES`, "Too many tries. Please wait a few minutes."
- **Response:** `publicOrder` (:33-47) adds `discountPaise` and `coupon: { code, percentOff } | null`.

### Amounts read elsewhere

- **Payments:** Razorpay is asked for `totalPaise` (commercePayments.ts:179), which already holds the discount, and
  capture checks compare against it. No change.
- **Refunds:** caps read `totalPaise` (commerceRefunds.ts:88-97), so a refund can never exceed what was paid. No
  change; a test proves it.
- **WhatsApp:**
  - In `order_confirmed`, {{3}} is `totalPaise`, the amount paid.
  - In the shop's `shop_new_quote_order` alert, {{2}} is the sweets after the discount (`subtotalPaise - discountPaise`),
    so the shop never expects more money than the customer pays. The template has no free-text slot, so the alert
    doesn't name the code, and no variable is added.
  - R16's quote message "Sweets ₹{{3}} + delivery ₹{{4}} = total ₹{{5}}" sends the sweets after the discount as {{3}},
    so the sum adds up. The template text is unchanged.
- **Admin orders:** `asOrder` (postgresAdmin.ts:41-51) adds the same two fields as `publicOrder`, at the top level
  beside `amountPaise` (not inside `quote`).
- **Quotes list:** `GET /admin/delivery-quotes` waiting items add `discountPaise` and `coupon` beside
  `subtotalPaise`, so the shop sets the charge knowing the sweets after the discount.
- **Analytics:** Postgres analytics report no sales figure (`sales: null`), so nothing changes there.
- **Legacy test checkout:** the SQLite test checkout (`razorpayTest.ts`, never in production) is left alone.

### Admin routes (`server/infrastructure/couponStore.ts`, new; mounted like `deliveryZoneAdminRoutes`)

All of these routes:
- sit behind `adminOnly` (session, origin, `X-SKS-Auth` and CSRF);
- call `recheckAdmin` before each write;
- use `json({limit:'1kb', inflate:false})` and strict zod bodies;
- answer errors with `adminFailure`;
- write one `recordAction` audit row inside each write's transaction.

| Route | Body | Success | Errors |
| --- | --- | --- | --- |
| `GET /admin/coupons` | none | 200 `{data:[{code, percentOff, active, version, updatedAt}]}`, sorted by code | |
| `POST /admin/coupons` | `{code, percentOff}` | 201, the coupon | 400 `INVALID_INPUT`; 409 `COUPON_EXISTS`; 409 `COUPON_LIMIT` |
| `PATCH /admin/coupons/:code` | `{percentOff?, active?, version}`, with at least one of the first two | 200, the coupon with `version` + 1 | 400; 404 `NOT_FOUND`; 409 `VERSION_CONFLICT` |
| `DELETE /admin/coupons/:code` | none | 204 | 400; 404 `NOT_FOUND` |

- The audit actions are "Coupon added", "Coupon changed" and "Coupon deleted". Each names the code and the percent.
- Delete is a real delete, because orders keep their own copy.

## Screens (Frontend)

### Admin: a new "Coupons" section

- Add a `navigation` entry "Coupons" (AdminPage.tsx:28-40) and a self-contained `src/pages/AdminCoupons.tsx` that
  takes `csrfToken`, mirroring `AdminDeliveryZones.tsx`.
- **Add form:** **Coupon code** (text, shown in capitals, up to 20 characters), **Discount %** (a whole number from 1
  to 90) and an **Add coupon** button. Each error shows under its own field.
- **A hint under the form (C-d):** "Codes can be guessed. Turn a code off when its offer ends. For a code meant for a
  few customers, add random letters, like DIWALI7KQ2."
- **The list** shows each code with its percent and whether it is on. Each row has:
  - **Change %** (a number and Save);
  - **Turn off** or **Turn on**;
  - **Delete**, which asks first: "Delete coupon DIWALI10? Orders that used it keep their discount."
- **Access:** works by keyboard and with a screen reader, with visible focus and 44 px targets, down to 320 px wide.

### Checkout

- **The box:** `CustomerCheckout` gets a **Coupon code (optional)** box above the reserve button. Its value, in
  capitals, goes into `orderInput()` as `couponCode`. The browser does no discount maths; the estimate says "Coupon
  checked when you continue".
- **After reserving:** the server's summary shows Items, "Coupon DIWALI10 (10% off sweets) −₹31.00", Delivery and
  Total.
- **Errors:** on 409 `COUPON_INVALID` or 429 `COUPON_TRIES`, the message shows by the box and takes focus (the R15-1
  pattern), and nothing is reserved. Removing the code lets the shopper go on.
- **Other screens:** the order history and the admin order view show the coupon line. R16's quote card (§9) shows
  Sweets, Coupon, Delivery and Total.

## Tech stack and commands

Express 5, Prisma 7, zod 4, express-rate-limit (already installed), node:test. No new dependency.

- Type check and build: `npx tsc -b --force`, then `npm run build:api`.
- Unit tests: `npm run test:api`.
- Postgres: `npm run test:orders:postgres` and `server/productionAdmin.postgres.test.mjs`.
- Browser: `npm run test:checkout:browser`.
- MySQL twin: the eight-suite run on MySQL 8.0 and MariaDB 10.11.

## Project structure

| Path | Change |
| --- | --- |
| `server/prisma/schema.prisma` and migration `…_coupons` | `Coupon`, the order columns, the CHECKs |
| `server/infrastructure/couponStore.ts` (new) | Admin routes and the coupon read |
| `server/infrastructure/customerOrders.ts` | `couponCode` input, hash, read, `orderAmounts`, `publicOrder` fields |
| R16's quote code | Uses `orderAmounts` |
| `server/infrastructure/whatsapp.ts` | R16 quote {{3}} = sweets after the discount |
| `server/infrastructure/postgresAdmin.ts` | Mount the routes; `asOrder` fields |
| `server/app.ts`, `server/index.ts` | The wrong-code limiter and its Redis store |
| `src/pages/AdminCoupons.tsx` (new), `src/pages/AdminPage.tsx` | The Coupons section |
| `src/pages/CustomerCommerce.tsx`, `src/pages/PostgresCheckoutPayment.tsx` | The code box, the summary line, the errors |
| `docs/api-contracts.md`, `docs/DATABASE_SCHEMA.md` | Rows and schema notes |
| MySQL line (`codex/mysql-foundation`) | The twin migration and its tests |

## Testing strategy

TDD, test first:

1. **`orderAmounts`:** 1%, 10% and 90% on odd subtotals; it matches special-offer rounding; the ₹1 rule; delivery is
   never discounted.
2. **Orders (Postgres):**
   - a good code: the snapshot and total are written, and the Razorpay attempt amount equals the total;
   - unknown, turned-off and deleted codes, and the ₹1 rule: each gets 409 `COUPON_INVALID` with the same body, and no
     order, hold or payment row is written;
   - a lower-case code works;
   - a body with `discountPaise`, `couponPercent` or `totalPaise` is 400;
   - the percent changed between two orders: each order keeps its own percent;
   - the code deleted: the old order is unchanged.
3. **Idempotency:**
   - the same key with the same code replays the order, also when the retry types the code in another case;
   - the same key with another code is 409 `ORDER_CHANGED`;
   - an order without a code has the same hash as before the release (a fixed expected hash from today's code).
4. **Wrong-code limits**, tested through the mounted `POST /orders` route, not the handler alone (C2):
   - 10 failed coupon orders go through to 409, and the 11th gets 429 `COUPON_TRIES`;
   - another customer isn't affected, even from the same IP, and good orders don't count;
   - a store error refuses the request rather than letting it through.
5. **R16** (a quote order with a code):
   - the AWAITING_QUOTE total is subtotal − discount;
   - the quoted total is subtotal − discount + delivery;
   - the link amount equals the total, and the webhook amount check passes;
   - the WhatsApp quote values {{3}}, {{4}} and {{5}} add up.
6. **Refunds:** the cap is the total paid.
7. **Admin routes:**
   - each 400: bad shape, 0, 91, 1.5, an extra field, a body over 1 KB;
   - each 403: no session, no CSRF, a revoked admin;
   - 404;
   - 409 `COUPON_EXISTS` (also when the same code comes in another case), `COUPON_LIMIT` and `VERSION_CONFLICT`;
   - one audit row per change.
8. **Migration:**
   - it applies to a fresh database, and to an upgrade from R16's migration with orders in it;
   - old orders get `discountPaise` 0 and pass the new CHECK;
   - on each engine, these rows are refused: a discount with no code; a code without a percent; a percent without a
     code; a lower-case code; a coupon row whose discount doesn't match its percent;
   - the twin behaves the same on MySQL 8.0 and MariaDB 10.11, with the code columns case-sensitive;
   - the repair line passes in its three cases, and the twin's repair notes also pass a half-applied case.
9. **Browser (Frontend):**
   - an admin adds, changes, turns off and deletes a code by keyboard at 320 and 1440 px;
   - checkout with a good code shows the coupon line and the total;
   - a bad code shows the message and moves focus to it;
   - axe is clean.

Mutants to catch:
- the discount is taken from the request;
- the coupon is read outside the order transaction;
- a turned-off code is accepted;
- the discount is applied to delivery;
- the code is left out of the idempotency hash;
- the lookup is case-sensitive.

## Boundaries

- **Always:**
  - the discount and the totals come from the `Coupon` row read inside the order transaction;
  - orders keep a snapshot;
  - tests use fixture codes such as `TEST10`;
  - the migration is additive, with a MySQL twin and a repair line.
- **Ask master first:** any other change to the payment code; a new dependency; WhatsApp template wording; a coupon that
  touches delivery.
- **Never:**
  - trust an amount or a percent from the browser;
  - list codes publicly;
  - put the owner's real codes in code, seeds or tests;
  - change existing orders.

## Success criteria

- An admin can add, list, change, turn off and on, and delete codes with the two boxes. Each change has an audit row.
- A shopper with an active code sees "Coupon … −₹X" and the lower total before paying, and Razorpay is asked for that
  total.
- A wrong, turned-off or deleted code gets one simple message and reserves nothing. The 11th failed try in 15 minutes
  gets 429.
- Orders keep their coupon after the code is changed or deleted, and refunds never exceed what was paid.
- For R16 quote orders, the quote card, the payment link and the WhatsApp quote message agree that
  Sweets − Coupon + Delivery = Total.
- The tests pass on Postgres. The twin passes on MySQL 8.0 and MariaDB 10.11. The repair line is rehearsed.

## Out of scope (deferred)

- Start and end dates.
- Usage limits, in total or once per customer.
- A minimum order value.
- Fixed ₹-off coupons and free-delivery coupons.
- Codes for chosen products or categories only.
- Automatic coupons, links that apply a code, and more than one code per order.
- A count of orders per code in the admin list (it can come from orders later).
- Coupons in the legacy SQLite test checkout.

## Decisions (12 Dec 2026)

1. **Who manages codes:** any admin, as with prices, with one audit row per change. Shoppers never see the list.
2. **Range:** 1–90%, the same as special offers.
3. **Scope:** sweets only (combos included), never delivery. One code per order.
4. **Snapshot:** on the order. Delete is a real delete.
5. **Rounding:** as for special offers, with a ₹1 minimum for the sweets after the discount.
6. **Code shape:** 3–20 characters, letters A–Z and digits 0–9, in any case.
7. **No separate "check code" endpoint:** the code is checked when the order is reserved, and the reserved order shows
   the discount before payment. That adds no public lookup that would help someone guess codes.
8. **Wrong-code limit:** 10 per 15 minutes for each signed-in customer. There is no per-IP limit on today's hosting
   (C3, SK-1).
9. **At most 100 codes.**
10. **Release:** Release 17, built on R16. Backend builds the server part after R16's server part lands. Frontend builds
    the screens against this contract.
11. **Auditor review (12 Dec):** PASS. Folded in above:
    - C1: the non-atomic MySQL twin, corrected so the repair reads `information_schema` with no `IF [NOT] EXISTS`;
    - C2: the limiter's mount order;
    - C-a: hash the capitalised code;
    - C-b: pin the amount in the snapshot CHECK;
    - C-c: `utf8mb4_bin` on the order's code too;
    - C3: drop the IP backstop;
    - C4: the NULL-safe snapshot CHECK.

    C-d becomes the admin hint and advice to the owner. The Firebase console check from C-e (whether Email/Password
    sign-up is on and used) goes on the pre-payments list.
