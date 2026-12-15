# Spec Delta: Offers payable through the live order route (R19) — V1

Status: approved V1 (15 Dec 2026). Security review: PASS (auditor, 68a7033), no blockers. Folded in below: its Lows
O-1 (the offer id fits int4) and O-2 (no empty `IN ()` lists), and its note to read offers in id order.
Release 19, the payments go-live prep. It ships dark: the live PostgreSQL checkout stays off until the owner's Razorpay KYC.
Spec branch: `codex/offer-checkout-spec`, cut from main `0b70d11`. Code branch later: `codex/offer-checkout`, from the same base.
Builds on: `docs/coupon-codes-spec.md` (R17), `docs/delivery-quotes-spec.md` (R16), `docs/delivery-charges-spec.md` (R15),
and the live offer of 14 Dec (migration `20261214000200_assorted_sweets_offer`).

## Objective

Today a bag that holds a special offer can't use the PostgreSQL checkout. The bag shows "Offer checkout unavailable"
(`src/pages/CustomerCommerce.tsx:170`), because the order route takes only catalog SKUs
(`server/infrastructure/customerOrders.ts:24`, `KS-<product>-<weight>`). After this change:

- A shopper can put a published offer (today only **ASSORTED SWEETS**, ₹750) in the bag, alone or with sweets, and
  reserve and pay for it through the same order route, payment, webhook and refund paths as any other order.
- The server prices every offer line from the database. The browser sends only the offer's SKU and a quantity.
- Coupons never apply to offer lines (master's decision, 14 Dec: offer boxes are fixed-price).

Users: shoppers ordering the offer box, and the shop, which sees the offer line in the admin order views.

## Current behavior

- `POST /api/v1/orders` accepts `items[].sku` matching `^KS-[1-9]\d{0,15}-(?:250g|500g|1kg)$` only. Each line references a
  `ProductVariant` (`CommerceOrderLine.variantId`, part of the line's primary key) and holds stock in `InventoryDay`.
- The test-delivery checkout (`server/delivery.ts:192`, loopback only) already prices `OFFER-<id>` from the offer list on
  the server, at the price the storefront shows (`offerPricePaise`).
- The coupon percent comes off the whole `subtotalPaise` (`orderAmounts`, `server/deliveryQuotes.ts:29`), both when the
  order is placed and when the shop sets a quote charge (`deliveryQuoteService.ts:153`).
- At capture, an order with no variant lines goes to review as `STOCK_UNAVAILABLE` (`commercePayments.ts:118`).

## New behavior

### 1. Order input

- `items[].sku` also accepts `OFFER-<id>`, where `<id>` is the `SpecialOffer.id` (`^OFFER-[1-9]\d{0,9}$`). The id
  must also fit PostgreSQL's int4 (at most 2147483647); a larger id is an offer that can't exist, so it is 409
  `OFFER_UNAVAILABLE`, never a 500 (audit O-1).
  The browser already builds it this way (`src/pages/TestPayment.tsx:61`; the cart id of an offer is `-offer.id`).
- Quantity: 1 to **10** boxes per offer line. Sweets lines keep 1 to 100. The order still has 1 to 30 lines in all, with
  unique SKUs. A larger offer quantity is 400 `INVALID_INPUT`, the same as any schema failure.
- The strict schema is unchanged otherwise. The browser never sends a price, title or total; one sent is 400.
- Idempotency is unchanged. The sorted `items` (offer SKUs included) are part of the intent hash, so a replayed key with a
  different offer or quantity is `ORDER_CHANGED`. Earlier orders keep their hashes: they held only `KS-` SKUs.

### 2. Pricing, inside the order transaction

- After the customer lock, the server reads each requested offer row with `FOR SHARE`, by id in id order, and requires
  `published = true`, `archived = false` and `basePricePaise IS NOT NULL`. `FOR SHARE` holds an admin edit or archive until
  this order commits, as the zone and coupon reads already do.
- Unit price = the storefront's formula, one shared helper: `round(basePricePaise × (100 − discountPercent) / 100)`
  (today in `mapOffer`, `foundationSpecialOffers.ts:41`). The code moves it to one exported function that both use.
- Any requested offer missing, unpublished, archived or without a price: the whole order is refused with
  409 **`OFFER_UNAVAILABLE`**, "This offer is no longer available. Please remove it from your bag." This is a new error
  code (public contract change, listed in `docs/api-contracts.md` with the code).
- Offer lines hold **no stock**: they don't read or lock `InventoryDay`, don't count toward a variant's held quantity, and
  aren't decremented at capture. The box is made from the shop's sweets after the customer calls or WhatsApps their
  choice (the offer's own text). See Open question 1.
- Every raw query with `IN (${Prisma.join(ids)})` over variant ids runs only when the order has variant lines, since an
  empty list is invalid SQL (audit O-2): the placement stock read (`customerOrders.ts`), the capture `FOR UPDATE` and
  `heldByOthers` (`commercePayments.ts`), and the quote recheck (`deliveryQuoteService.ts`).

### 3. Snapshot on the order

A new table, one row per offer line, keeps what the customer bought and paid, for display and refunds:

| Column | Type | Meaning |
| --- | --- | --- |
| `orderId` | uuid, FK `CommerceOrder` (Restrict) | the order |
| `offerId` | int, FK `SpecialOffer` (Restrict) | the offer; offers are archived, never deleted |
| `title` | varchar(100) | offer title at order time |
| `quantity` | int, 1–10 | boxes |
| `unitPricePaise` | int, > 0 | the server price at order time |
| `lineTotalPaise` | int | `unitPricePaise × quantity` (CHECK) |

Primary key `(orderId, offerId)`. Index on `(offerId, orderId)`.
A later edit or archive of the offer never changes a placed order. An order paid after the offer was archived is still
honoured at its snapshot price.

### 4. Coupon base excludes offers

- A new column `CommerceOrder.offerPaise` (int, default 0): the sum of the order's offer lines. `subtotalPaise` stays the
  sum of **all** lines, sweets and offers, so the existing totals CHECK still holds.
- `orderAmounts` gains the offer part: the percent comes off `subtotalPaise − offerPaise` only, and
  `totalPaise = (subtotalPaise − offerPaise − discountPaise) + offerPaise + deliveryPaise`.
  Both callers pass it: the order route and the quote service (`deliveryQuoteService.ts:153`, from the order row).
- New CHECKs: `offerPaise BETWEEN 0 AND subtotalPaise`, and `discountPaise <= subtotalPaise − offerPaise`.
  Earlier orders have `offerPaise = 0` and pass both.
- The coupon copy's CHECK from R17 (`CommerceOrder_coupon_snapshot`) ties the discount to the whole subtotal, so it would
  refuse a coupon order with an offer box. The migration swaps it, under the same name and in the same statement, for
  one on `subtotalPaise − offerPaise`. Earlier orders (offerPaise 0) pass both. (Found while building; not in 68a7033.)
- A coupon must still leave at least ₹1 of sweets: `(subtotalPaise − offerPaise) − discountPaise >= 100`. An order with a
  coupon and **only** offer lines has nothing to discount, so it is refused with the existing 409 `COUPON_INVALID`
  ("This coupon code doesn't work for this order."). An order with a coupon, sweets and offers gets the percent off the
  sweets only.
- The coupon rate limit (10 failed coupon orders per customer per 15 minutes) is unchanged.

### 5. Delivery zones and quotes

- The charge depends on the PIN code's zone, the date and the slot (`deliveryQuote`), never on weight or items. An offer
  line therefore changes nothing in the charge or in the zone rules: an offer-only order to a `local` or `dispatch` zone
  pays that zone's charge, and to a `quote` zone it waits for the shop's charge like any other order.
- Quote orders: the quote total is `orderAmounts(subtotalPaise, couponPercent, deliveryPaise, offerPaise)` from the order
  row, so the coupon still skips the offer boxes when the shop sets the charge. The quote's stock recheck reads variant
  lines only; an offer-only quote order has no stock to recheck.
- The 2-open-quote-orders limit per customer counts offer orders the same as others.

### 6. Payment, capture, webhook, refunds

- The Razorpay order amount and every Payment Link amount still come only from `CommerceOrder.totalPaise` (or the quote
  row's `totalPaise`), computed above. No new amount path.
- Capture (`applyCapture`): the "no lines → review `STOCK_UNAVAILABLE`" rule changes to "no variant lines **and** no offer
  lines". Variant lines keep their stock recheck and decrement; offer lines have none. Amount, currency, hold expiry,
  duplicate and quote-superseded checks are unchanged.
- Webhook, reconcile sweep and refunds are unchanged. The refund limit stays the captured `totalPaise` less earlier
  refunds; a refund for an offer box is a partial refund the admin enters, as today.

### 7. Reading orders

- Customer `GET /api/v1/orders` and `/:id`: `items` lists offer lines after the sweets, as
  `{ sku: 'OFFER-<id>', productName: <title>, weightGrams: null, quantity, unitPricePaise, lineTotalPaise }`.
  `weightGrams` becomes nullable in the public shape (it is null only for offers).
- Admin order list and detail (`postgresAdmin.ts:61`) and the quote list (`deliveryQuoteRoutes.ts:91`) show offer lines
  with their title, quantity and price, weight shown as "Offer box".
- Analytics and reports read order totals, not lines; no change.

### 8. Data and privacy

- No new personal data. The offer line holds an offer id, its title, prices and a quantity.
- The R18 erasure (`customerErasure.ts`) scrubs the order's address, admin note and tracking number. Offer lines carry
  nothing personal, so erased orders need no extra step, and the tests check an erased order with an offer line.

### 9. Migration

Needed: one additive Prisma migration, `20261215000100_offer_order_lines`, in one transaction:
the new table, its FKs, CHECKs and index; `CommerceOrder.offerPaise` with default 0; the new order CHECK and the
swapped coupon CHECK (§4).
No data change and no drop. It gets **its own repair line** in `docs/migration-recovery.md`, written and rehearsed
(failed, committed-not-recorded, healthy) with the code, and decided by whether the new table exists.
MySQL twin for `codex/mysql-foundation`: the same table and column, noted for that branch, later.

### 10. Frontend (the Frontend agent's items)

- Bag and checkout: remove the "Offer checkout unavailable" panel. `orderInput` sends `OFFER-<id>` for offer lines
  (`product.id < 0`), as `TestPayment.tsx` does.
- After reserving, every amount shown comes from the server's order: items, coupon line, delivery and total. The
  estimate before reserving stays labelled "Estimated".
- Coupon box text, shown when the bag holds an offer: "Coupons don't apply to offer boxes."
- `OFFER_UNAVAILABLE`: show the server message and keep the bag, so the shopper can remove the offer.
- The order page shows an offer line with the line "Call or WhatsApp us with your choice of sweets."
- **Go-live checklist item:** in `PostgresCheckoutPayment.tsx` (~line 99), the error line and the "Checkout closed"
  status get a focus move when they appear (`tabIndex={-1}` and focus), like `AdminDeliveryZones`, so keyboard and
  screen reader users land on them.

## Success criteria

1. A published, unarchived, priced offer can be ordered alone or with sweets; the order's `subtotalPaise`, `offerPaise`,
   `discountPaise` and `totalPaise` match the server formula, and the Razorpay order amount equals `totalPaise`.
2. A client-sent price, title or total is 400; a changed offer price in the DB is what the order uses.
3. An archived, unpublished, unpriced or missing offer is 409 `OFFER_UNAVAILABLE`, and nothing is written.
4. A coupon takes its percent off the sweets only; with only offer lines it is 409 `COUPON_INVALID`.
5. A quote-zone order with an offer line waits for the shop's charge; the quote total skips the offer for the coupon.
6. Capture of an offer-only order is `CAPTURED`, not review; no `InventoryDay` row changes. A mixed order still
   rechecks and decrements the sweets' stock.
7. An admin edit or archive of the offer after the order doesn't change the order's lines or totals.
8. **Must not change:** every existing order test (sweets-only orders, coupons, quotes, refunds, webhook, erasure)
   passes unchanged; earlier orders keep their totals and hashes; the migration rerun and repair line are rehearsed.

## Tests to plan

- PostgreSQL orders suite (`npm run test:orders:postgres`), new cases:
  - offer-only and mixed orders: amounts, the snapshot row, the response `items`;
  - tampered client price/title/total → 400; a changed DB price is used;
  - archived, unpublished, unpriced, unknown offer → 409 `OFFER_UNAVAILABLE`, no rows written;
  - quantity 11 → 400; the same offer twice → 400;
  - coupon with mixed bag → percent off sweets only; coupon with offer-only bag → `COUPON_INVALID`;
  - quote flow: an offer order on a quote PIN, shop sets the charge, the link amount equals the quote total;
  - capture: offer-only → PAID with no stock change; mixed → sweets stock decremented once;
  - concurrency: an admin archive racing an order waits on `FOR SHARE` and the order uses one consistent row;
  - erasure of a customer whose order holds an offer line.
- Migration test: replay all migrations into a fresh schema and onto live-like rows; a rerun changes nothing; the CHECKs
  refuse a bad `offerPaise` or a discount larger than the sweets.
- Unit: the shared offer price helper and `orderAmounts` with `offerPaise`.
- Browser test on the fixture build (`npm run test:checkout:browser`, CI test-site build and `SKS_TEST_CHROME`): add the
  offer to the bag, reserve, see the server total and the coupon note, pay with the Razorpay test fixture.

## Boundaries

- Always: server-side prices and totals only; `FOR SHARE` on every row a price comes from; new error codes in
  `docs/api-contracts.md`; tests before code (TDD).
- Ask first: any change to the webhook, refund or reconcile paths beyond §6; new dependencies; CI or workflow edits.
- Never: a price from the browser; stock holds for offers without the owner's word; live keys or production data in tests.

## Out of scope (deferred)

- Stock or a daily box limit for offers: owner decision first (Open question 1).
- Collecting the customer's choice of sweets in the checkout form: today it's by call or WhatsApp, as the offer text says.
- Combos with no price (`basePricePaise` null) stay enquiry-only.

## Open questions

1. Should the shop cap ASSORTED SWEETS boxes per dispatch day? This spec holds no stock for offers; a cap would need an
   owner number and a small stock row.
2. Is 10 boxes per order the right upper bound for an offer line?
