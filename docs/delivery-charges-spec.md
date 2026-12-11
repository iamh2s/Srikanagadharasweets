# Spec: Delivery charges by distance — V1

Status: approved V1 (11 Dec 2026, by master under the owner's standing delegation; the answers are in Decisions).
Base: Release 13 `c7cae34`. Branch: `codex/delivery-charges`.

## Objective

The owner's rule (policy answers, 10 Dec): "Delivery all over India. The charge and the delivery time depend on the
distance." There is no free-delivery threshold (Release 9 removed it).

Today `server/delivery.ts` uses test zones: PIN 600001 is `test-local` at ₹50 and every other PIN is `test-regional`
at ₹90. Both `deliveryRoutes` (`app.ts`) and order creation (`server/infrastructure/customerOrders.ts`, through
`testDeliverySelection`) read them. V1 replaces them with real zones:

- Each delivery PIN code falls into one of five distance bands from the shop in Ambur (635802).
- Admins set each band's charge and delivery days in the admin area, as they set product prices. The code never
  contains an amount.
- A band with no charge set is closed for paid orders. Checkout tells the shopper to call the shop.
- Only the server computes the charge and the total. The browser only shows them.

Users: shoppers anywhere in India, who see the real charge and when the order will arrive before paying; and admins,
who set and change the charges.

## Zones

Zone ids are stable and are stored in orders, so never rename them. A PIN code's zone is the **longest matching prefix**
(1 to 5 digits) in the table below. Prefixes live in code (`server/deliveryZones.ts`) and change only through review
with tests. A PIN that matches no prefix is not serviceable. That covers every PIN starting with 9 (Army Post Office).

| Zone id | Name shown | PIN prefixes (proposed) | Slots |
| --- | --- | --- | --- |
| `local` | Ambur and nearby | `6357`, `6358` (Ambur, Pernambut, Vaniyambadi, Alangayam, Jolarpet and the villages around them) | Timed: morning or afternoon on the chosen date, delivered by the shop |
| `tamil-nadu` | Tamil Nadu and Puducherry | `60`–`64` (Tamil Nadu, including the rest of 632 and 635: Vellore, Gudiyattam, Tirupattur, Krishnagiri, Hosur; Puducherry 605, Karaikal 609) | Dispatch date plus expected days |
| `south` | South India | `50`–`59` (Telangana, Andhra Pradesh, Karnataka), `67`–`69` (Kerala; also Mahe 673 and Yanam 533) | Dispatch date plus expected days |
| `india` | Rest of India | `1`, `2`, `3`, `4`, `7`, `8` | Dispatch date plus expected days |
| `far` | North-East, J&K, Ladakh, Sikkim and islands | `18`, `19` (Jammu and Kashmir, Ladakh), `737` (Sikkim), `744` (Andaman and Nicobar), `78`, `79` (North-East), `68255` (Lakshadweep) | Dispatch date plus expected days |

Edge PINs the tests pin down:
- 635802 (the shop), 635751 and 635851 → `local`.
- 632001, 635601, 635109, 600001, 605001 and 609602 → `tamil-nadu`.
- 560001 and 682001 → `south`; 682551 → `far`.
- 110001 → `india`; 737101, 744101, 781001, 190001 and 194101 → `far`.
- 999999 and 900001 → no zone.

`local` is kept tight because a timed shop delivery is a promise. The owner can ask to widen it later. The checkout
shows the charge and the expected window, not the zone name; the name is for the admin form.

## Charges and days (data, set by admins)

There is a new table, `DeliveryZone`, with one row per zone id. The migration seeds the five rows with **no charge**,
so every zone starts closed and no amount is invented.

| Column | Type | Rule |
| --- | --- | --- |
| `id` | `VARCHAR(32)` primary key | One of the five ids above (CHECK). |
| `chargePaise` | `INTEGER NULL` | Null means closed for paid orders. Otherwise 0 to 500000 (₹5,000), CHECK. 0 is allowed: free delivery is the admin's choice, not a threshold. |
| `minDays`, `maxDays` | `SMALLINT NULL` | Days from dispatch to delivery, 0 ≤ min ≤ max ≤ 30 (CHECK). Null and not editable for `local`. For every other zone both must be set before it can open. |
| `version` | `INTEGER NOT NULL DEFAULT 0` | Optimistic check, like the announcement bar. |
| `updatedAt`, `updatedBy` | `TIMESTAMPTZ(3) NULL`, `VARCHAR(128) NULL` | Admin view only; the public API never returns them. |

A zone is **open** when `chargePaise` is set and, for non-local zones, both day columns are set.

`CommerceOrder` gets three additive, nullable columns that snapshot the zone at order time: `deliveryZone VARCHAR(32)`,
`deliveryMinDays SMALLINT` and `deliveryMaxDays SMALLINT`. An admin changing a zone later never changes an existing
order or its WhatsApp text. Orders placed before this release keep nulls and read as they do today.

Migrations: `2026121x_delivery_zones` is additive (create the table, seed 5 closed rows, add 3 nullable order
columns). It has a MySQL/MariaDB twin with the same name on `codex/mysql-foundation`, in backticks with the same
CHECKs. The copy tool learns the new table.

## Dates and slots

- **Earliest date, every zone.** Unchanged from today's rule: tomorrow in IST, one more day after the 15:00 IST cutoff,
  never a Sunday. The horizon stays 30 days. Stock (`InventoryDay`) stays keyed by this date, the dispatch date.
- **`local`.** The shopper picks a date and a slot, `morning` (09:00–12:00 IST) or `afternoon` (14:00–18:00 IST), as
  today. The delivery date is the dispatch date.
- **Every other zone.** The shopper picks a dispatch date. The only slot is `dispatch`, with no time window. Checkout
  shows the dispatch date and the expected window: dispatch + `minDays` to dispatch + `maxDays`, in calendar days.
- `slotId` accepts `morning`, `afternoon` or `dispatch`. A slot that doesn't fit the PIN's zone is 409
  `SLOT_UNAVAILABLE`. `CommerceOrder.deliverySlot` (VARCHAR(20)) stores `dispatch` as is.
- **WhatsApp confirmation.** The approved template says "We will deliver it on {{4}}, {{5}}." Its wording does not
  change, so Meta doesn't need to approve it again. For `local` orders and older orders, {{4}} and {{5}} stay exactly
  as today. For `dispatch` orders:
  - {{4}} is the expected window, for example `15–18 December 2026` (or a single date when min = max).
  - {{5}} is `after dispatch on 12 December 2026`.
  - Both use the order's snapshot columns and keep the 60-character limit.
- **Admin orders.** The admin order view already shows a date with no times for an unknown slot. It adds the zone name
  and the expected window.

## Server computes everything

- `GET /pincodes/:pincode`, `GET /delivery/slots`, checkout preview and `POST /orders` all read the zone from
  `DeliveryZone` through one function, `deliveryQuote(pincode, date, slotId, now)`. It returns
  `{ zone, chargePaise, minDays, maxDays, slot }`, or a reason: `NO_ZONE`, `ZONE_CLOSED` or `SLOT_UNAVAILABLE`.
  No production path uses the test zones any more. The legacy SQLite Razorpay test checkout (`razorpayTest.ts`, built
  only when `testDelivery && (!foundationReadiness || localAdmin)`, so never in production) keeps its test zones,
  private to that path, so its tests stay as they are.
- `POST /orders` reads the zone row inside its transaction, after the stock lock (`SELECT … FOR SHARE` on Postgres,
  `LOCK IN SHARE MODE` on MySQL). It writes `deliveryPaise` and the snapshot from that read. If an admin changes the
  charge between preview and order, the order uses the new charge, which the order response shows before payment.
- The payment code is unchanged. Razorpay is asked for `CommerceOrder.totalPaise`, which already includes
  `deliveryPaise`. The browser never sends a charge or a total, and any it sends is ignored by the strict schemas.

## Admin writes

- `GET /admin/delivery-zones` lists the five zones with every column and `open`.
- `PATCH /admin/delivery-zones/:id` takes `{chargePaise, minDays, maxDays, version}` (strict, at most 1 KB, integers
  only). `null` for `chargePaise` closes a zone. On success: 200, `version` + 1, one `AdminAuditEvent` "Delivery zone
  changed" naming the zone id only, and the next quote uses the new values.
- Guards are the same as the announcement and offer writes: admin session, recheck of a revoked admin, origin lock and
  CSRF header, the admin write rate limit, an allowlisted strict body, bounded integers, and the usual error shape.
- Errors:
  - 400 `INVALID_INPUT`: a bad id shape, an extra field, a non-integer, out of range, min > max, or days on `local`.
  - 404 `NOT_FOUND`: an unknown zone id.
  - 409 `VERSION_CONFLICT`: a stale version.
  - 409 `ZONE_INCOMPLETE`: opening a non-local zone without both days.

## Tech stack and commands

Express 5, Prisma 7, zod 4, node:test. No new dependency.

- Type check and build: `npx tsc -b --force`, then `npm run build:api`.
- Unit tests: `npm run test:api`.
- Postgres tests (disposable loopback database, fixture data only): `npm run test:orders:postgres` and the admin suite
  `server/productionAdmin.postgres.test.mjs`.
- MySQL twin: the eight-suite run on `codex/mysql-foundation`, on MySQL 8.0 and MariaDB 10.11.

## Project structure

| Path | Change |
| --- | --- |
| `server/deliveryZones.ts` (new) | Prefix table, `zoneFor(pincode)` and `deliveryQuote`. |
| `server/delivery.ts` | Routes read zones; test zones removed. |
| `server/infrastructure/customerOrders.ts` | Order uses the zone read in its transaction and writes the snapshot. |
| `server/infrastructure/whatsapp.ts` | {{4}} and {{5}} for `dispatch` orders. |
| `server/infrastructure/postgresAdmin.ts` | Zone admin routes, order view fields. |
| `server/prisma/schema.prisma` and the migration | Table and columns. |
| `src/…` (Frontend) | Checkout text for the window and "call the shop"; admin zone form. |
| `docs/api-contracts.md`, `docs/DATABASE_SCHEMA.md` | Rows and schema notes. |

## Testing strategy

TDD, test first:

1. `zoneFor` covers every band and every edge PIN listed above, including 9xxxxx and the longest-prefix wins (682551
   versus 682001). This is a unit test with no database.
2. A closed zone refuses payment. With a zone's charge null: `/pincodes` says `serviceable:false` with reason
   `ZONE_CLOSED`, preview and `POST /orders` answer 409 `DELIVERY_UNAVAILABLE`, and no order, hold or payment row is
   written. Same for a non-local zone with days unset.
3. The server's charge is inside the total. An order's `deliveryPaise` equals the zone's charge and
   `totalPaise = subtotal + deliveryPaise`. A charge changed between preview and order gives the new one, and a body
   carrying `deliveryPaise` or `totalPaise` is 400.
4. Slots. `local` offers morning and afternoon. Other zones offer only `dispatch`, and a timed slot there is 409. The
   WhatsApp parameters for a `dispatch` order match the window text, stay within 60 characters, and don't change after
   an admin edits the zone.
5. Admin validation. Each 400, 404 and 409 case above; no session gives 403; a bad CSRF token gives 403; a stale version
   gives 409; one audit row per change; the public lookups never show `updatedBy`.
6. Migration. Applies to a fresh database and to one at the previous migration with orders in it: the old orders keep
   null snapshots and the five rows are closed. The MySQL/MariaDB twin is tested the same way.

Mutants to catch: shortest-prefix match, charge taken from the request, closed zone treated as open, snapshot not
written.

## Boundaries

- **Always:** amounts and days come only from `DeliveryZone`; the server computes every total; fixture data in tests;
  additive migrations with a MySQL twin.
- **Ask first:** any change to the payment code (none planned); a new dependency; changing the WhatsApp template wording;
  changing the PIN prefix table after approval.
- **Never:** put an amount in code, seeds or tests that reach production; trust a charge or total from the browser;
  delete or rewrite existing orders.

## Success criteria

- No production code path uses `testZone` or a hard-coded charge.
- With every zone closed, no PIN can place a paid order, and checkout asks the shopper to call the shop.
- With a zone opened by an admin, its PINs show that charge and window, and the paid total includes it.
- WhatsApp confirmations read correctly for `local` and `dispatch` orders, and for orders placed before the release.
- The tests above pass on Postgres. The twin passes on MySQL 8.0 and MariaDB 10.11.

## Out of scope (deferred)

- Charges by weight or order value: the owner's rule names distance only.
- A courier integration, tracking numbers, or live courier rates.
- Admin-edited PIN prefixes: V1 keeps them in reviewed code.
- Per-PIN overrides or exact kilometre distances.
- Cash on delivery.
- Deleting the legacy SQLite Razorpay test checkout (`razorpayTest.ts` with `paymentStore`) and its test zones: a later
  cleanup.
- A per-zone preparation time.
- The expected delivery window in the customer's account order details. V1 shows the dispatch date there; shoppers see
  the window at checkout and in the WhatsApp confirmation.

## Decisions (11 Dec 2026)

1. **Local reach:** `6357` and `6358` only. The rest of 632 and 635 is `tamil-nadu`, delivered by courier.
2. **Bands:** five. Kerala stays in `south`. `far` is shown as "North-East, J&K, Ladakh, Sikkim and islands", and the
   checkout shows the charge and the window rather than a zone label.
3. **Preparation time:** today's fixed rule for every zone.
4. **Charge ceiling:** ₹5,000.
5. **Legacy test checkout:** never runs in production, so V1 leaves it alone with its own private test zones.
6. **Who edits:** any active admin, as with product prices, with one audit row per change.
7. **Contract:** approved. The storefront reads only `serviceable` and `earliestDate`, so dropping `leadDays` breaks
   nothing. Frontend builds the checkout text and the admin form after the API lands.
