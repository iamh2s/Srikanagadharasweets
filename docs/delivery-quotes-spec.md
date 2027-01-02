# Spec delta: the shop confirms the delivery charge (R16)

Status: approved by master (11 Dec 2026, under the owner's standing word). The auditor's first review of 7b6147d (1 High, 9 Medium, 9 Low, 3 Info) is folded in with master's decisions. The auditor signed off b5479c9 on 11 Dec; its notes N1–N3 and I-a–I-e are folded in with the first code commit, each as a spec line and a §14 row. Master's rulings of 11 Dec on those notes, and the 7 changes master approved, follow (I-d: `notifiedAt`). No code before that review and R15 being live.

Extends R15, docs/delivery-charges-spec.md on `codex/delivery-charges` (13954ad). That spec isn't on main yet. R16 is built on R15's tip once R15 is live.

## Objective

The owner asked (by voice, 11 Dec ~14:35 IST): for some places, after a customer orders, the shop decides that order's delivery charge and when the parcel is sent. The customer pays through Razorpay (UPI and the other methods Razorpay offers), and messages go out on WhatsApp. "Make this one as simple handle on the admin for us."

One part changes from the owner's literal flow (decided by master): **the customer pays once, sweets and delivery together, after seeing the full total.** The shop never charges for the sweets first and then charges for delivery separately later. The reasons:
- Consumer protection: the Consumer Protection (E-Commerce) Rules 2020, Rule 7(1)(e), require the total price with its breakup, delivery included, before purchase. A second charge after the purchase is drip pricing.
- Cost: a refused later charge would mean a refund, and the shop would lose the Razorpay fee.

Success means four things:
1. For a zone the admin sets to "Shop confirms", a customer places an order without paying.
2. The admin enters one charge and a send time.
3. The customer gets the breakup, the total and one Razorpay Payment Link, and pays exactly that total once.
4. The admin marks the parcel sent, and the customer is told.

## Current behaviour (R15)

- Each `DeliveryZone` row has `chargePaise`: null means closed, a number means open. It also has `minDays` and `maxDays`. Every zone starts closed.
- Checkout pays immediately through a Razorpay Order (`POST /payments/attempts`), at the charge the server reads in the order transaction.
- Order holds: stock is held for 15 minutes (`heldUntil`), and the unpaid order expires at 30 minutes (`expiresAt`). Holds count only unpaid orders whose `heldUntil` is in the future.
- `payment.captured` marks the order PAID through `applyCapture`. That function checks the amount equals the total and the currency is INR, that the hold hasn't expired, and that stock is available, then decrements stock. Anything else goes to PAYMENT_REVIEW.
- WhatsApp sends one approved template (`order_confirmed`), only for paid, opted-in, non-gift orders, through the `CommerceNotification` sender.

## New behaviour

### 1. Zone mode (additive)

`DeliveryZone.mode` is a new column, `VARCHAR(8) NOT NULL`, with one of three values:

| Mode | What the customer gets |
| --- | --- |
| `FIXED` | R15 as it is: the preset charge and days, paid at checkout. |
| `QUOTE` | The shop confirms the delivery charge for each order. |
| `CLOSED` | "Call the shop". |

- **Backfill:** a row with `chargePaise` null becomes `CLOSED`; otherwise `FIXED`. Today's behaviour is unchanged.
- **New CHECK:** `("mode" = 'FIXED') = ("chargePaise" IS NOT NULL)`. A `QUOTE` or `CLOSED` zone stores no charge, so if the code is rolled back to R15, R15 reads those zones as closed and can never sell at a stale fixed price.
- **Days:** the R15 rules stay (both set or both null; never on `local`). A `FIXED` zone outside local still needs its days. `QUOTE` and `CLOSED` may keep their days, but nothing shows them.
- **Admin:** `PATCH /admin/delivery-zones/:id` gains a required `mode`. `chargePaise` must be null unless the mode is FIXED, which is 400 INVALID_INPUT. ZONE_INCOMPLETE still applies to FIXED. The audit detail reads "quote" when a zone switches to QUOTE.
- **Any zone may be QUOTE, local included.** A QUOTE zone has no timed slots.

### 2. Checkout in a QUOTE zone

`GET /pincodes/:pincode` adds `mode`. For QUOTE it returns `serviceable: true`, `chargePaise: null`, `slots: "quote"` and `earliestDate` (the R15 preparation rule). `GET /delivery/slots` returns one `{id:"quote", date}`.

`POST /orders` with `slotId: "quote"`:
- **Mode check:** the order transaction reads the zone `FOR SHARE`, as R15 does.
  - mode QUOTE: the order is created with `deliveryPaise = 0`, `totalPaise = subtotalPaise`, `quoteState = AWAITING_QUOTE`, `quoteVersion = 0` and no window snapshot.
  - mode FIXED or CLOSED: 409 SLOT_UNAVAILABLE or DELIVERY_UNAVAILABLE, as in R15.
  - `slotId: "quote"` never works on a FIXED zone, and timed or dispatch slots never work on a QUOTE zone (409 SLOT_UNAVAILABLE).
- **Totals CHECK:** `total = subtotal + delivery` stays true in every state, because the quote changes delivery and total together.
- **Stock hold:**

  | Order state | `heldUntil` | `expiresAt` |
  | --- | --- | --- |
  | AWAITING_QUOTE | `createdAt` + 24 h (the shop's quote deadline) | `createdAt` + 24 h 30 min |
  | After a quote | the link's `expireBy` + `PAY_GRACE` (10 min, for a payment started just before expiry) | `expireBy` + `ORDER_TAIL` (30 min) |

  The window CHECK `createdAt < heldUntil < expiresAt` holds in every state.
- **Releasing the hold:** expiry releases stock by time, as today. A cancel or an expiry sets `heldUntil = LEAST(heldUntil, now)`, so the units free up at once and the window CHECK holds even for a late event (§5). `expireBy` follows the send choice (§3).
- **Open-order limit:** at most 2 open quote orders (AWAITING_QUOTE, or QUOTED and unpaid, with or without an active link) per customer. A third is 409 QUOTE_LIMIT. This stops one account from holding stock for 48 hours by repeated orders. The count runs inside the order transaction after R15's customer lock, so two concurrent orders can't both pass.
- **Pay attempts:** `POST /payments/attempts` on any order with a `quoteState` is 409 QUOTE_ORDER. A quote order is paid only through its link.

- **Signed in only:** QUOTE checkout needs a signed-in customer, the same as the existing checkout.
- **The 24-hour rule:** if the shop doesn't confirm the delivery charge within 24 hours of the order, the order is cancelled and nothing is charged (§5).
- **`POST /orders` 201** for a QUOTE order adds `quoteDeadline` (= `heldUntil`).

Checkout copy (contract for Frontend, see §9). The "how" part follows the buyer's contacts: SMS always; email only when the buyer's profile has one; WhatsApp only when the opt-in box is shown and ticked:

> "The shop will send you the delivery charge and the total by SMS[, by email][ and on WhatsApp]. You pay once, by a Razorpay link. Nothing is charged now. You can also pay from My orders."

### 3. Admin quote

`POST /api/v1/admin/delivery-quotes/:orderId`:
- **Body:** `{"deliveryPaise", "send": {"kind":"SOON"} | {"kind":"DATE","date":"YYYY-MM-DD"}, "version"}`, JSON at most 1 KB.
- **Headers:** an `Idempotency-Key` (UUID) is required. The rules:
  - one UUID per intent (version + charge + send);
  - the client reuses the same key after a network error or a 503;
  - the client makes a new key when any field changes;
  - the server binds the key to `(orderId, intentHash)`, where `intentHash` is the hash of the canonical body. The same key with another body, or on another order, is 409 QUOTE_CHANGED;
  - a retry while the first attempt still holds its 30 s lease is 409 QUOTE_IN_PROGRESS, "Please try again in 30 seconds."
- **Guards:** adminOnly, same origin, X-SKS-Auth, CSRF, then recheckAdmin, as for offer writes.
- **Validation:** `deliveryPaise` is an integer from 0 to 500000. Any `totalPaise` or `subtotalPaise` field in the body is 400.
- **Cap:** at most `MAX_QUOTES_PER_ORDER = 20` quote attempts per order, a failed attempt included; the 21st is 409 QUOTE_CAP. Every quote texts the buyer, and `<uuid>:<version>` stays within Razorpay's 40-character `reference_id`.

**Send time and link lifetime (named constants).**

| Constant | Value |
| --- | --- |
| `SOON_SEND_DELAY` | 30 min |
| `SOON_LINK_TTL` | 1 h |
| `DATE_SEND_HOUR_IST` | 14:00 (the start of the afternoon slot in `server/delivery.ts` `deliverySlots`: the shop's afternoon dispatch, before its 15:00 cutoff) |
| `DATE_SEND_LEAD` | 2 h |
| `DATE_LINK_TTL_MAX` | 24 h |
| `LINK_TTL_MIN` | 15 min (Razorpay's minimum for `expire_by`) |
| `PAY_GRACE` | 10 min (`heldUntil = expireBy + PAY_GRACE`) |
| `ORDER_TAIL` | 30 min (`expiresAt = expireBy + ORDER_TAIL`) |

- `SOON` ("In 30 minutes"): `sendAt = now + SOON_SEND_DELAY`; `expireBy = now + SOON_LINK_TTL`.
- `DATE` ("Tomorrow", "In 2 days", "Pick a date"; from tomorrow up to 30 days ahead in IST): `sendAt` = that date at `DATE_SEND_HOUR_IST`; `expireBy = max(now + LINK_TTL_MIN, min(now + DATE_LINK_TTL_MAX, sendAt − DATE_SEND_LEAD))`. So a "Tomorrow" link expires by 12:00 noon tomorrow at the latest, and an evening quote still gives the buyer the night and the morning to pay.
- An admin-picked date may be any day the admin chooses: no Sunday rule here (decided, master 11 Dec).
- `expireBy` is rounded down to whole seconds, because Razorpay takes Unix seconds.

The server runs these steps. The lock order is always the order row, then its `DeliveryQuote` rows, then `InventoryDay` rows.

1. **Transaction A: claim only.** It changes no order column, no stock and no `dispatchDate`.
   1. Lock the order `FOR UPDATE`.
   2. **Key lookup**, right after the lock. The key's row is read `FOR UPDATE` (after the order, never before), so a sweep takeover waits for this transaction:
      - the same key with the same order and hash: an ACTIVE or PAID row replays its stored result (200); a CREATING row inside its lease is 409 QUOTE_IN_PROGRESS; a CREATING row past its lease continues as this request's own attempt: steps 3, 4 and 6 run again, it takes a fresh lease and `leaseToken`, an ACTIVE row of the order is marked CANCELLING again, and steps 2–6 follow; a FAILED, CANCELLED or EXPIRED row is 409 VERSION_CONFLICT;
      - the same key with another order or another hash: 409 QUOTE_CHANGED.
   3. Require `quoteState` AWAITING_QUOTE or QUOTED and `paymentState` UNPAID, else 409 QUOTE_NOT_ALLOWED. Require `now < heldUntil`, else 409 ORDER_EXPIRED: a quote is never sent after the stock hold has ended.
   4. Require `version = quoteVersion`, else 409 VERSION_CONFLICT. A new attempt's number is one past the highest attempt the order has had, failed ones included, because a failed attempt keeps its number and its Razorpay `reference_id` (R16-1); if that is over `MAX_QUOTES_PER_ORDER`, 409 QUOTE_CAP.
   5. **Unfinished rows of this order** under another key: a CREATING row inside its lease is 409 QUOTE_IN_PROGRESS. A CREATING row past its lease, or a CANCELLING row, is resolved first ("Unfinished rows" below, outside this transaction), and then the request starts again at step 1, once.
   6. **Stock, read only:** when the send day (IST) differs from `dispatchDate`, read that day's stock against the other open holds, without locks or writes. A shortfall is 409 STOCK_UNAVAILABLE.
   7. **Claim:** insert the `DeliveryQuote` row in state CREATING with that `version`, `referenceId = <orderId>:<version>`, `deliveryPaise`, `totalPaise = subtotalPaise + deliveryPaise` (computed by the server only, in the one function that also totals a checkout: items, then delivery, then the payment amount; R17's discount goes in there, before the total), `sendKind`, `sendAt`, `expireBy`, the key and hash, `createdBy`, and a 30 s lease with a fresh `leaseToken` on the database clock. If the order has an ACTIVE row, mark it CANCELLING. The two partial unique indexes (§12) refuse a concurrent claim: 409 QUOTE_IN_PROGRESS.
2. **Cancel the old link**, when step 1.7 marked one CANCELLING. Razorpay cancels only a link in the `created` state and answers 400 otherwise. The server never parses the error text: after any 400 it re-fetches the old link (`GET /v1/payment_links/:id`) and acts on its `status`:
   - `paid` or `partially_paid`: that link was the valid quote. Apply or review its payment (§4), not as QUOTE_SUPERSEDED. Mark the new row FAILED and answer 409 ALREADY_PAID.
   - `cancelled` or `expired`: the old link is dead, so carry on.
   - `created` (for example "an update is already in progress"), a timeout or any other provider error: in one short transaction, put the old row back to ACTIVE and end the new row's lease (`leaseUntil = now`). Answer 503 PAYMENT_LINK_UNAVAILABLE. The order, its stock and its `dispatchDate` are as they were, and the same key can retry.
3. **Create the Payment Link.**
   - `amount = totalPaise`, `currency = INR`, and `accept_partial = false` sent explicitly (it is also the default).
   - `reference_id = referenceId`, with notes holding the order id and the version.
   - `expire_by = expireBy` (above).
   - `notify = {sms: false, email: false}` and `reminder_enable = false`. Nothing reaches the buyer before transaction B commits (step 5).
   - `customer` holds the **buyer's checkout profile** name, phone (`+91` plus 10 digits; Razorpay accepts 8 to 14 characters including the country code) and email, never the delivery address contact (a gift's contact is the receiver).
   - `description` names the order.
   - A 400 "payment link creation with reference ID already attempted" means an earlier attempt created it: fetch it with `GET /v1/payment_links?reference_id=`. Use that link only while it is adoptable: `created`, for the row's `totalPaise` in INR, with its `expire_by` still ahead but not later than the row's `expireBy` (our create sends it in whole seconds), and a trusted `short_url` (below). Otherwise the row is marked FAILED, that link is cancelled (a `paid` answer goes through §4) and the answer is 503 PAYMENT_LINK_UNAVAILABLE (auditor I-c).
   - Any other provider error or a timeout: end the lease and answer 503 PAYMENT_LINK_UNAVAILABLE. The row stays CREATING for the same key's retry or for "Unfinished rows".
   - **`short_url` check:** it must be `https://` with the host `rzp.io` or `razorpay.com`. Any other value counts as a provider error and the link is cancelled.
4. **Transaction B.**
   1. Lock the order again, then the quote row `FOR UPDATE`.
   2. **Takeover check:** if the row is already ACTIVE with this link id, another attempt finished it: return the stored result. If the row is still CREATING with this request's `leaseToken`, carry on. If an end (§5) or a paid capture has marked it FAILED, answer as step 3 would: 409 ORDER_EXPIRED when the order is still open but its hold or the order has run out, else 409 QUOTE_NOT_ALLOWED (auditor I-b). Otherwise another attempt has taken it over: 409 QUOTE_IN_PROGRESS. For ORDER_EXPIRED and QUOTE_NOT_ALLOWED, cancel the link after commit, only if no row holds its link id. For QUOTE_IN_PROGRESS, leave the link alone: the attempt that took the row over, or the sweep, adopts it by reference (I-1). A `paid` answer to that cancel goes through §4.
   3. Re-check the order: `quoteState` AWAITING_QUOTE or QUOTED, `paymentState` UNPAID, `now < heldUntil`, `now < expiresAt`, and `version > quoteVersion` (no later quote has replaced it). A failure marks the row FAILED, cancels the link after commit, and answers 409 QUOTE_NOT_ALLOWED or ORDER_EXPIRED.
   4. **Stock:** when the send day differs from `dispatchDate`, lock that day's `InventoryDay` rows `FOR UPDATE`, re-check against the other open holds, and move `dispatchDate`. A shortfall marks the new row FAILED and the old CANCELLING row CANCELLED (its link is already cancelled), cancels the new link after commit, and answers 409 STOCK_UNAVAILABLE. The order then stays QUOTED with no active link until a new quote or `heldUntil`.
   5. Mark the old CANCELLING row CANCELLED first, then the new row ACTIVE with the link id, `shortUrl` and `expireBy`. `expireBy` is taken from the fetched link's `expire_by`, the time Razorpay enforces, and the order's windows below follow it (auditor I-c).
   6. Update the order: `deliveryPaise`, `totalPaise`, `quoteState = QUOTED`, `quoteVersion = version`, `heldUntil = expireBy + PAY_GRACE`, `expiresAt = expireBy + ORDER_TAIL`.
   7. Write one audit row "Delivery quote sent" with the order id and the detail "N paise, send SOON|date". Enqueue the WhatsApp quote message (§7).
5. **Send the link, after B commits:** `POST /v1/payment_links/:id/notify_by/sms`, and `/notify_by/email` when the buyer's profile has an email. The first send that reaches the buyer, by SMS or email, sets the row's `notifiedAt` (auditor I-d; decided, master 11 Dec). A failure changes nothing else: the link stays ACTIVE, `notifiedAt` stays null, and the buyer still has My orders and WhatsApp. The admin can press "Send again".
6. **Response:** 200 with `{orderId, version, deliveryPaise, totalPaise, payUrl, expireBy, send, sendAt, sendText, notified}`. `sendText` is the server-made phrase the customer reads ({{7}} in §7, e.g. "today, within 30 minutes"); the admin card shows the same text. `notified` is `notifiedAt is not null`, read from the row, so a same-key replay returns the stored quote with the same `notified` and makes no notify call (auditor I-d).

**Send again.** `POST /api/v1/admin/delivery-quotes/:orderId/notify` with `{"version"}`, under the admin guards and an audit row "Delivery quote link resent":
- It needs the order's ACTIVE row of that version, else 409 VERSION_CONFLICT.
- It calls `notify_by/sms`, and `/email` when there is one.
- At most 3 per quote version, else 409 NOTIFY_LIMIT.
- 200 `{sms, email}`; 503 PAYMENT_LINK_UNAVAILABLE when both calls fail. A send that reaches the buyer sets `notifiedAt` when it is still null.

**Unfinished rows.** The sweep, the paid webhook, `/check`, the cancel routes and other quote requests resolve them **without the original key**. A CANCELLING row is always resolved before a CREATING row, so recovery cancels the old link before anything new can be adopted:
- **CANCELLING:** re-run the cancel (400 → re-fetch, as in step 2).
  - `paid` / `partially_paid`: it was the valid quote. Apply it (§4). Then mark the order's CREATING row FAILED and cancel its link if one exists.
  - `cancelled` / `expired`: mark the row CANCELLED.
  - `created`, a timeout or an error: leave it for the next sweep.
- **CREATING past its lease:** `GET /v1/payment_links?reference_id=<referenceId>`.
  - An adoptable link exists (step 3: `created`, the row's amount, `expire_by` ahead and not past the row's; auditor I-c), and the order still passes B's checks with no CANCELLING row left: adopt it through transaction B (as this row's attempt, with a fresh `leaseToken`), then send it (step 5).
  - A link exists that isn't adoptable, or the order can't take it: mark the row FAILED and cancel the link unless a row holds it. A `paid` answer goes through §4.
  - No link: mark the row FAILED.
- The resolver never creates a link. Only a quote request creates one, after every CANCELLING row of the order is resolved.

### 4. Payment

`POST /webhooks/razorpay` is the existing route. Its signature is checked against `RAZORPAY_WEBHOOK_SECRET`, and the event id is required. It now also accepts `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired` and `payment_link.cancelled`. Per Razorpay, the paid payloads contain the `payment_link`, `order` and `payment` entities, and the expired and cancelled ones contain `payment_link` only.

**Time limits.** Razorpay needs a 2xx within 5 s, and after 24 h of failed retries it disables the webhook, which is the one webhook for every payment. So:
- Each Razorpay call has a 2 s timeout, and all of one webhook's calls share a 3 s budget (auditor I-e): a call starts only while time is left, and is cut off when the budget ends. A timeout or a spent budget is "try again later".
- **Bounded 503:** a webhook answers 503 only while `now < created_at + RETRY_WINDOW` (30 min). It uses the payment's `created_at` when the signed payload has a payment, else the event's. After that it records what it can and answers 204: a captured payment known from the signed payload gets a `CommerceCapture` row with reason `UNVERIFIED` (§12). The sweep and `/check` carry on from there.
- A payment we can't attribute to ourselves is never a 503 (below). A lookup that fails is not that: it is "try again later" (R16-2).

**Parsing Razorpay bodies (decided, master 11 Dec; L7).** Every Razorpay body (webhook, link fetch, payment fetch, cancel, create and notify answers) is strict on the fields we rely on: ids, `amount`, `amount_paid`, `currency`, `status`, `reference_id`, `created_at`, and `payments[].payment_id` / `status`. `payments[].plink_id` is checked only when it is there: Razorpay lists the field, but its own example of a paid link comes without it, and until 2 January 2027 no paid courier link was ever read because of that. An answer that cannot be read logs `razorpay_answer_unreadable` with field names only. Unknown or extra fields are ignored. A malformed or partial answer means "try again later": a 503 inside the window, the sweep, or 503 PAYMENT_UNCONFIRMED from `/check`. It is never PAYMENT_REVIEW. REVIEW is only for well-formed answers that fail a check.

**`payment_link.paid`:**
1. Find the row by the signed payload's `reference_id`. No row means not ours: 204 and a log line.
2. If the row, or another row of the order, is unfinished (CREATING or CANCELLING), resolve it first ("Unfinished rows", §3). If that can't finish yet: 503 inside the window.
3. **Re-fetch** the link (`GET /v1/payment_links/:id`). Count only `payments` items whose `status` is `captured`.
   - None: not paid yet (for example `authorized` only). 503 inside the window, else 204.
   - Two or more: fetch and record each payment. The earliest (by Razorpay's `created_at`, then id) binds the order's `CommercePayment` in PAYMENT_REVIEW `MULTIPLE_CAPTURES`; its capture is `APPLIED` and is refunded the R15 way. Every other one is recorded `MULTIPLE_CAPTURES` and listed under "To refund" (auditor I-a). R15's reconcile of a FIXED order's Razorpay order does the same.
4. Fetch that payment (`GET /v1/payments/:payment_id`), with the id taken from the re-fetched link, never from the payload.
5. **Checks** on these well-formed answers:
   - the link id is the row's link id, and `reference_id` matches
   - `amount` = `amount_paid` = the row's `totalPaise`. The link's `status` needn't be `paid`: a captured payment counts on a link that reads `expired` or `cancelled` too, and the core decides whether it pays the order or waits for a refund (auditor N1)
   - the payment's `plink_id`, when given, is the link id, its `status` is `captured`, its `amount` equals the total, and its currency is INR

   The link's own `order_id` is not used: it appears in Razorpay's samples but not in the documented fields.
6. **Apply** in one transaction, through the shared core (below).

**`payment.captured`:**
- Its `order_id` matches a `CommercePayment`: the R15 path, plus the capture record (below).
- Otherwise the server looks for its link with `GET /v1/payment_links?payment_id=<id>`. A link whose `reference_id` is one of ours runs the `payment_link.paid` steps for that link.
- Anything else is not ours, for example a link the owner made in the Razorpay dashboard: 204 and a log line, never 503 (L3). Only a lookup that answers decides this: a timeout, an error or a malformed answer is "try again later", 503 inside the window (R16-2).
- Both events reach one apply path, and the capture record makes the second one a no-op.

**`payment_link.expired` and `payment_link.cancelled` (M9):**
- Re-fetch the link first. If it carries a captured payment, whatever its `status` says, apply the payment (steps 3–6).
- Otherwise mark that row EXPIRED or CANCELLED. The order itself stays open until `heldUntil` (auditor N1): a payment Razorpay started before `expireBy` may still be captured during `PAY_GRACE`, and rule 5 then makes the order PAID. The sweep ends the order at `heldUntil` (§5). An event for any row but the order's ACTIVE one changes only that row.
- A row of a superseded link (CANCELLED, FAILED) or one being cancelled (CANCELLING) changes nothing on the order.

**`payment_link.partially_paid`** can't happen with `accept_partial = false`. If it ever arrives, the re-fetched answer fails the amount check: PAYMENT_REVIEW `AMOUNT_OR_CURRENCY`.

**The shared core** (`applyCapture`, decided by master on 11 Dec for every order, FIXED checkout included). One transaction:
1. Lock the order.
2. **Record the capture:** insert `CommerceCapture(providerPaymentId, orderId, amountPaise, currency, providerCreatedAt, reason)` with `ON CONFLICT DO NOTHING`. The same payment id again changes nothing, and the webhook answers 204. The exception is an `UNVERIFIED` row: its payment carries on through steps 3–8, and the row moves once to its final reason, audited (§12; auditor N2).
3. **Which payment counts:**
   - The order already has a `CommercePayment` bound to a different payment id: this one is `DUPLICATE_CAPTURE`, recorded for refund, and the order is unchanged. This applies whether that row is CAPTURED or REVIEW. R15 kept only a flag and dropped the id.
   - The order has ended, or the quote row is CANCELLED or FAILED, or it is EXPIRED but not the order's current version: `QUOTE_SUPERSEDED`, recorded for refund, and the order is unchanged. Its ACTIVE link, if any, can still be paid.
   - A quote row that is ACTIVE or CANCELLING is the valid quote, and so is an EXPIRED row of the order's current version while the order is open (auditor N1); rule 5 then judges the hold. A FIXED order's own Razorpay order is valid as in R15.
4. For the valid payment, create or bind the `CommercePayment` row: state CAPTURED, `providerPaymentId`, and `providerOrderId` = the fetched payment's `order_id` (the link id when it has none). Its capture record gets reason `APPLIED`.
5. **Hold (M1):** judged by the **re-fetched payment's `created_at` < `heldUntil`**: Razorpay's own value, never the webhook body or the browser. FIXED orders gain that fetch where R15's path doesn't have it.
   - `created_at ≥ heldUntil`: PAYMENT_REVIEW `HOLD_EXPIRED`, refunded as in R15.
6. **Stock:** lock the day's `InventoryDay` rows `FOR UPDATE`.
   - If the hold has already been released (`heldUntil` past or reset), take the units again only if they are available now.
   - If they aren't, or a held order is short: PAYMENT_REVIEW `STOCK_UNAVAILABLE`, refunded as in R15.
7. Otherwise decrement the stock, mark the order PAID with `paidAt`, mark the quote row PAID, and mark any CREATING row of the order FAILED (cancel its link after commit).
8. An amount or currency mismatch: PAYMENT_REVIEW `AMOUNT_OR_CURRENCY`, with the capture recorded.
9. Store the event id (`CommercePaymentEvent`, deduplicated by `X-Razorpay-Event-Id` and the payload hash; the same id with a different payload is 409 EVENT_CONFLICT).

**Refunding extra captures.** Every `CommerceCapture` whose reason isn't `APPLIED` or `UNVERIFIED` is refunded by an admin, never automatically: it shows in the admin Payment review under "To refund" (§9), and one press refunds it through the existing admin refund flow, extended to name the payment (§10, §12):
- the same Razorpay refund call to that payment id, with the refund row's id as the idempotent receipt;
- at most that capture's amount, minus its refunds that haven't failed;
- never an `APPLIED` capture (R15's refund of the order's own payment covers it), nor an `UNVERIFIED` one before it is checked: 409 PAYMENT_UNAVAILABLE (auditor N2).

**Admin "Check payment".** `POST /admin/delivery-quotes/:orderId/check` (admin guards, then recheckAdmin: I-4):
1. Resolve the order's unfinished rows.
2. Fetch the ACTIVE row's link:
   - paid: apply as above;
   - expired or cancelled: expire as in §5;
   - otherwise: `waiting`.
3. A timeout or a malformed answer is 503 PAYMENT_UNCONFIRMED. A database outage is the usual 503 `DEPENDENCY_UNAVAILABLE`, never `PAYMENT_UNCONFIRMED` (I-5).
4. The answer carries `endedCharge` (§5).

It also re-tries the order's `UNVERIFIED` captures.

**Sweep.** It runs only where the order routes mount (§13), every 5 minutes, in batches of 10 with `FOR UPDATE SKIP LOCKED`, and **one transaction per order** (M6), so one bad order can't jam a batch. It covers:
- unfinished rows (§3): CREATING rows past their lease, and CANCELLING rows older than 1 minute;
- **every ACTIVE quote**, checked every 30 minutes (`lastCheckedAt`) and once more after `expireBy`: paid → apply; expired → expire (§5). A payment found this way before `heldUntil` becomes PAID under rule 5, not a refund;
- `UNVERIFIED` captures, re-verified and applied or kept for refund;
- AWAITING_QUOTE orders past `heldUntil` → EXPIRED `NOT_CONFIRMED`;
- QUOTED orders with no ACTIVE row past `heldUntil` → one last re-fetch of the current version's link, whose captured payment is applied (rule 5), then EXPIRED `LINK_EXPIRED` (auditor N1). If Razorpay can't answer, the next sweep looks again; from `expiresAt` the order ends without that look.

### 5. Expiry and cancellation

Every end below sets `heldUntil = LEAST(heldUntil, now)`, never `now` alone. A late event (after a Render sleep or Razorpay's backoff) then still satisfies the window CHECK `createdAt < heldUntil < expiresAt` (M6). Each end also marks the order's CREATING rows FAILED and cancels their links, if they exist, after commit.

| Trigger | Who | Result |
| --- | --- | --- |
| `payment_link.expired`, or the sweep after `expireBy`, for the order's **ACTIVE** row | Razorpay or the server | The link is re-fetched first: if it carries a captured payment, the payment is applied (§4). Otherwise the row is EXPIRED, and the order stays open until `heldUntil` (`expireBy + PAY_GRACE`) for a payment started before `expireBy` (auditor N1). Then the sweep sets `quoteState = EXPIRED` and `quoteEndReason = LINK_EXPIRED`, the hold ends, and the "Not completed" message goes (§7). The same event for any other row changes only that row (M9). |
| No quote by `heldUntil` (24 h) | Sweep | Order EXPIRED, `NOT_CONFIRMED`, hold ended, message sent. |
| Shop cancels: `POST /admin/delivery-quotes/:orderId/cancel` `{"version","reason":"NOT_DELIVERABLE"\|"CUSTOMER_ASKED"}` | Admin, with audit | Resolve unfinished rows, then cancel the ACTIVE link at Razorpay first. If it turns out paid: the payment is applied and the answer is 409 ALREADY_PAID. Otherwise the order is CANCELLED, the hold ends, and the message goes. |
| Customer cancels: `POST /orders/:id/cancel` | The signed-in buyer, own order, CSRF | Allowed while AWAITING_QUOTE, or QUOTED and unpaid. The same steps as the shop cancel, without a message, except that CREATING rows are never adopted: the end marks them FAILED and cancels their links, so no Pay link reaches the buyer seconds before the cancel (I-3). |
| A cancel while a quote request is between A and B | Admin or buyer | The cancel marks the CREATING row FAILED. Transaction B then fails its re-check, answers 409 QUOTE_NOT_ALLOWED and cancels its link (§3 step 4.3). |
| `payment_link.cancelled` | Razorpay | Re-fetched as above. Our own cancels are already recorded. An unexpected cancel of the order's ACTIVE row is treated like an expiry. |

Each end sets `quoteEndReason`, which the buyer's order page shows:

| `quoteEndReason` | Set by | Buyer sees |
| --- | --- | --- |
| `LINK_EXPIRED` | Link expiry | "The payment link expired. Nothing was charged." |
| `NOT_CONFIRMED` | No quote within 24 h | "The shop couldn't confirm the delivery charge in time. Nothing was charged." |
| `NOT_DELIVERABLE` | Admin cancel | "The shop can't deliver to this address. Nothing was charged." |
| `CUSTOMER_CANCELLED` | Buyer cancel, or admin cancel with `CUSTOMER_ASKED` | "You cancelled this order. Nothing was charged." |

"Nothing was charged." holds only when no capture was recorded for the order (U-2). The buyer's order, the admin order list, and the 200 answers of `/cancel` and `/check` carry `endedCharge`: `null` when the order is not UNPAID or has no `CommerceCapture` row; otherwise `{amountPaise, refunded}`, the sum of its captures, with `refunded` true once `PROCESSED` refunds cover all of it. The page then says the payment of that amount "has been refunded" or "will be refunded" in place of "Nothing was charged."

### 6. Sent

`POST /api/v1/admin/orders/:id/dispatch`:
- **Body:** `{"courier"?, "tracking"?}`, each at most 60 printable characters.
- **Guards:** admin guards and audit "Order sent".
- **Which orders:** every PAID order: FIXED, QUOTE and local-slot alike. One admin action and one "on the way" message for all.
- **Effect:** sets `dispatchedAt`, `courierName` and `trackingNumber`, and enqueues the dispatch message.
- **Errors:** 409 NOT_PAID; 409 ALREADY_SENT on a second press. "Sent" can't be undone in V1. `"again": true` sends the customer's email once more and corrects the courier details (docs/api-contracts.md).

### 7. Messages

The existing `CommerceNotification` sender sends these. Each message goes out only while `WHATSAPP_ORDER_MESSAGES` is on and the order has an opt-in. For a QUOTE order the opt-in label becomes `wa-v2`, whose text covers the charge, the link and dispatch updates.
- The channel names are `WA_QUOTE_<version>` (one row per quote version), `WA_DISPATCH` and `WA_CLOSED`. The R16 migration widens R8's `CommerceNotification_channel` CHECK to these, `WA_SHOP_NEW` and R8's `WHATSAPP`. The `(orderId, channel)` unique index keeps one row per order and channel. An R15 build claims and shows only `WHATSAPP` rows, so it leaves the new ones alone.
- Each template name gets its own environment variable, next to `WHATSAPP_TEMPLATE_NAME`: `WHATSAPP_QUOTE_TEMPLATE` (default `delivery_quote`), `WHATSAPP_DISPATCH_TEMPLATE` (default `sks_order_on_the_way`) and `WHATSAPP_CLOSED_TEMPLATE` (default `order_not_completed`). They share R8's switch, phone number id, token and language. A name that isn't lower-case letters, digits and `_` turns these three messages off with R8's `WHATSAPP_CONFIG_INVALID` warning, and R8's confirmation keeps working.
- **Enqueued with the change it reports**, in the same transaction, with `ON CONFLICT DO NOTHING`:
  - `WA_QUOTE_<version>` in B, when that version goes ACTIVE;
  - `WA_DISPATCH` in "Mark as sent";
  - `WA_CLOSED` at every end of a quote order, except the buyer's own cancel;
  - `WA_SHOP_NEW` when a QUOTE order is placed, only while the shop alert is on.
  The quote and closed rows are written only for an order whose opt-in label is `wa-v2`. `WA_DISPATCH` is written for every order whose consent covers order updates: `wa-v2`, and `wa-v3` on other orders (owner, 30 December). The old `wa-v1` covers the confirmation only, so it gets none of them.
- **Checked again just before each send.** The times are compared on the injected clock, as holds are; claims and leases stay on the database clock. A row that no longer fits is FAILED without a send: `NOT_ELIGIBLE` when the order moved on, `GAVE_UP` when its time passed.
  - `WA_QUOTE_<version>`: that version is still the ACTIVE row, the order is unpaid, and the row's `expireBy` is ahead.
  - `WA_DISPATCH`: the order is paid, not cancelled, not refunded in full, and was marked sent within the last 24 hours.
  - `WA_CLOSED`: the order ended unpaid, no capture is recorded for it (the text says nothing was charged), and its `heldUntil` is within the last 24 hours. An end sets `heldUntil` to the end time at the latest.
  - `WA_SHOP_NEW`: the order still awaits its quote, and `heldUntil` is ahead.
  - The buyer rows go to the order's delivery contact, as R8's confirmation does. `WA_SHOP_NEW` goes to `SHOP_ALERT_WHATSAPP_TO`.
- Parameters are at most 60 characters each, as in R8, except the payment link ({{6}}). The link is sent whole: it is the stored `shortUrl`, already checked to be https on `rzp.io` or `razorpay.com`. Times read like "12 December 2026, 3:40 pm IST".
- **Fallback until the owner's Meta setup is done:** Razorpay's notify carries the link by SMS, and by email when the buyer has one (§3), the admin page shows the link with a Copy button, and the buyer's account order page shows "Pay ₹total".

Template text for the owner to submit to Meta later (Utility category, English; every variable comes from the order on the server):

**`delivery_quote`**
> Hello {{1}}, the shop has confirmed the delivery for your Kanagadhara Sweets order {{2}}. Sweets ₹{{3}} + delivery ₹{{4}} = total ₹{{5}}. Pay once with this secure Razorpay link: {{6}}. We will send your parcel {{7}}. The link is valid until {{8}}. Nothing is charged until you pay.

Examples: {{7}} "today, within 30 minutes" or "on 12 December 2026"; {{8}} "12 December 2026, 3:40 pm IST".

**`sks_order_on_the_way`** (header picture since 30 December; a fixed text header works too)
> Hello {{1}}, your Kanagadhara Sweets order {{2}} is on its way. Courier: {{3}}. Tracking number: {{4}}. Thank you for ordering with us.

When the admin leaves them blank, {{3}} is "the shop's delivery" and {{4}} is "not available".

**`order_not_completed`**
> Hello {{1}}, your Kanagadhara Sweets order {{2}} was not completed and nothing was charged. Reason: {{3}}. Please call the shop if you would like to order again.

{{3}} is one of "the payment link expired", "the shop could not confirm delivery in time", "the shop cannot deliver to this address" or "you asked us to cancel it" (an admin cancel with `CUSTOMER_ASKED`). A customer's own cancel sends no message.

**`shop_new_quote_order`** (to the shop's own number)
> New order {{1}} needs a delivery charge: sweets ₹{{2}}, PIN {{3}}. Please set it by {{4}} on the admin page.

{{4}} example: "12 December 2026, 3:40 pm IST" (the order's `heldUntil`).

#### Shop alert for new quote orders

- **V1: a count on the admin nav.** The "Delivery quotes" nav entry shows `counts.waiting` from `GET /admin/delivery-quotes` (§10).
- **Email can't go from the live server today.** Render Free blocks outbound traffic on ports 25, 465 and 587 since 26 Sep 2025 (https://render.com/docs/free, "Other limitations"; changelog entry of 16 Sep 2025). The nodemailer + `GMAIL_SMTP_USER`/`GMAIL_APP_PASSWORD` pattern of `referenceNotifications.ts` would fail there. Email waits for the Hostinger move (check that plan's outbound SMTP then), or a paid Render instance.
- **In R16 (decided, master 11 Dec): WhatsApp to the shop's number.** It uses HTTPS, so it works on Render Free, and it reuses the existing sender and outbox with one more template (`shop_new_quote_order`, below). It covers the design's main risk, a missed 24-hour deadline.
  - One row per new QUOTE order (channel `WA_SHOP_NEW`), enqueued in the order transaction and sent to `SHOP_ALERT_WHATSAPP_TO`, not to the customer.
  - It stays off unless `SHOP_ALERT_WHATSAPP_TO` (the shop's number, set in the hosting panel) and `WHATSAPP_SHOP_ALERT_TEMPLATE` are both set, with R8's switch on; both arrive with the owner's Meta setup. While it's off, no row is enqueued, and V1 works with the nav count alone. One of the two set alone, or a value that isn't a +91 mobile number or a template name, logs `WHATSAPP_SHOP_ALERT_INVALID` (never the value) and leaves the alert off.
  - The message carries no customer name or phone: only the order number, the sweets amount, the PIN and the deadline.

### 8. Policy wording (draft; not published until master says so)

**Shipping policy, "Delivery charges":**
> For most PIN codes the delivery charge is shown at checkout and included in the total you pay. For some places the shop confirms the delivery charge before you pay. You place the order without paying. Within 24 hours the shop sends you the delivery charge, the full total and a secure Razorpay payment link on WhatsApp, or by SMS and email. You pay once, the full total, from that link or from My orders. Nothing is charged until you pay. If the shop doesn't confirm the delivery charge within 24 hours, the link expires (after at most 24 hours, sooner when the parcel is due to go out sooner) or the shop cannot deliver, the order is cancelled and nothing is charged.

**Terms, "Orders that need a delivery quote":**
> For these orders the price is confirmed only when the shop sends the total with its delivery charge. Your order is accepted when you pay that total. Until then you may cancel from your account, and the shop may decline an order it cannot deliver. The shop never charges a delivery charge separately after you pay.

### 9. UI contract (Frontend implements after R15)

- **Checkout** (signed in only):
  - For `mode: "QUOTE"` there is no "Total" before the quote. The review shows "Sweets ₹X" and "Delivery: confirmed by the shop", then the copy in §2. The button reads "Place order (no payment now)". There is no Razorpay checkout.
  - The WhatsApp box uses the `wa-v2` label: "Send me the delivery charge, payment link and order updates on WhatsApp."
  - After a 201 the cart clears and the page shows the heading "Order NNN placed. Waiting for the shop's delivery charge (by <quoteDeadline>)", with focus on that heading.
- **Account order page** (`GET /orders/:id`):
  - AWAITING_QUOTE, or QUOTED with no active link (`quote: null`): "Waiting for the shop's delivery charge, by <quoteDeadline>". Never a dead Pay link.
  - QUOTED and unpaid: the breakup, "We will send it <sendText>", a "Pay ₹total" link to `payUrl` (same tab), "Valid until …", and Cancel.
  - From the link's `expireBy` the answer is `status` EXPIRED with `quoteEndReason` LINK_EXPIRED, so the page says "The payment link expired", though the order stays QUOTED until `heldUntil` and a payment Razorpay started before `expireBy` can still make it PAID (auditor N1).
  - EXPIRED or CANCELLED: the line for `quoteEndReason` (§5).
  - Once sent: "On its way", with the courier and tracking number.
- **Admin panel** at `/adminofkanagadhara/delivery-quotes`, nav entry "Delivery quotes" with the `counts.waiting` badge. Two groups, oldest first:
  1. **"Waiting for the delivery charge"** (AWAITING_QUOTE, and QUOTED unpaid). Each card shows the buyer's first name, city, PIN, zone, items, subtotal, and the urgency as text ("Quote by 3:40 pm", plus "Soon" under 2 h). The form:
     - **Delivery charge (₹)**: `inputmode="decimal"`, converted with R15's `rupeesToPaise`, 0 to 5,000.
     - **Send**: a radio group, "In 30 minutes" / "Tomorrow" / "In 2 days" / "Pick a date", with Tomorrow preselected; the date input's min and max are in IST.
     - A preview line "Total ₹…" in an `aria-live` region (display only; the server computes the real total).
     - The button "Send total to customer".
     - After sending, focus moves to a status line (the effect-after-commit pattern). The card then shows a read-only link input with Copy (with a fallback when the clipboard API is missing), "Valid until", `sendText`, and "Check payment". "Change charge" and "Cancel order" are secondary buttons; Cancel opens an inline reason choice and one confirm.
     - "Check payment" outcomes are plain lines (paid / expired / still waiting / sent to payment review).
     - After sending, a plain line says whether the link reached the buyer (`notified`). While `quote.notified` is false the card shows "Not sent yet" and "Send again" (auditor I-d). "Send again" stays a secondary button; at the limit it shows the server's NOTIFY_LIMIT text.
     - An order that is QUOTED with no active link (`quote: null`) shows "No active payment link. Send the total again."
  2. **"Paid, ready to send"**: every PAID order with no `dispatchedAt` (FIXED, QUOTE and local alike). Each card has optional courier and tracking fields and the button "Mark as sent and tell the customer", whose accessible name includes the order number. No confirm.
- **409 handling per code:** VERSION_CONFLICT or QUOTE_CHANGED reloads the card and keeps the typed values; a card that is gone (paid, expired, cancelled) moves focus to a panel status line; STOCK_UNAVAILABLE keeps the form open. Every error shows the server's message text (§10).
- **Links:** the UI renders `payUrl` only when it starts with `https://`.
- **Payment review page, "To refund" (decided, master 11 Dec):** refunds stay admin-initiated. Every capture whose reason isn't `APPLIED` or `UNVERIFIED` and isn't fully refunded is listed under "To refund", oldest first. Each shows the reason in plain words ("Paid twice", "Paid on a replaced or closed link", "Several payments on one link"), the amount, the Razorpay payment id and the order number, with one "Refund ₹X" button. One press refunds the remaining amount through the existing refund flow; the client makes one Idempotency-Key per press and reuses it on a retry.
- **Payment review page, "Not verified yet" (auditor N2):** captures still `UNVERIFIED` an hour after they were recorded, oldest first. Each shows the order number, the amount from Razorpay's event and the Razorpay payment id. The sweep keeps trying them; on a quote order the admin can also press "Check payment". No refund button: an unverified capture can't be refunded (§4).
- **Hard to miss:** the admin nav's "Payment review" entry shows `counts.toRefund`. When it is above 0, the Delivery quotes panel also shows a line at the top, "N payments to refund", linking to Payment review.
- **Zone page:** a three-option mode radio, "Fixed charge" / "Shop confirms" / "Closed"; the charge field shows only for Fixed. This R15 form change and the R16 server ship together.
- **Everywhere:** keyboard reachable, labelled fields, 44 px targets, reduced motion respected. At 320 px everything is one column and the long link wraps.

### 10. Contract rows (for docs/api-contracts.md when implemented)

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/pincodes/:pincode` | Adds `mode` `FIXED`\|`QUOTE`\|`CLOSED`. QUOTE: `serviceable:true`, `chargePaise:null`, `slots:"quote"`. |
| `GET /api/v1/delivery/slots` | QUOTE zone: `[{id:"quote",date}]`. |
| `POST /api/v1/orders` | `slotId` adds `quote`. 201 with `quoteState:"AWAITING_QUOTE"`, `deliveryPaise:0`, `quoteDeadline`. Signed in only. 409 `SLOT_UNAVAILABLE`, `DELIVERY_UNAVAILABLE`, `QUOTE_LIMIT`. |
| `GET /api/v1/orders/:id`, `GET /api/v1/orders` | Add `quoteState`, `quoteDeadline` (`heldUntil` while the order is open with no ACTIVE link: AWAITING_QUOTE, or QUOTED with none before its `expireBy`; else null), `quote` (`{deliveryPaise,totalPaise,payUrl,expireBy,send,sendAt,sendText}` from the ACTIVE row only while the order is unpaid, else null), `quoteEndReason` (EXPIRED or CANCELLED, else null), `endedCharge` (§5) and `dispatch` (`{at,courier,tracking}` or null). Status adds `AWAITING_QUOTE` (also shown for a QUOTED order with no ACTIVE link before its `expireBy`) and `CANCELLED`. From `expireBy` a QUOTED unpaid order shows `EXPIRED` with `quoteEndReason` `LINK_EXPIRED` (auditor N1). |
| `POST /api/v1/orders/:id/cancel` | Buyer only, CSRF. 200 `{orderId, status:"CANCELLED"}`, or 409 `QUOTE_NOT_ALLOWED` / `ALREADY_PAID`, 404. |
| `POST /api/v1/payments/attempts` | 409 `QUOTE_ORDER` for a quote order. |
| `POST /api/v1/webhooks/razorpay` | Adds the `payment_link.*` events (§4). 400 `INVALID_SIGNATURE`/`INVALID_INPUT`, 409 `EVENT_CONFLICT`, 503 only inside 30 min of the payment's `created_at` and only for a payment that is ours, 204 otherwise. |
| `POST /api/v1/admin/refunds` (R15) | Adds optional `providerPaymentId`: refunds that extra capture (reason neither `APPLIED` nor `UNVERIFIED`), at most its amount minus refunds that haven't failed. 409 `PAYMENT_UNAVAILABLE` (R15's status) for an unknown, `APPLIED` or `UNVERIFIED` capture. |
| `GET /api/v1/admin/payment-review` (R15) | Adds `toRefund` (captures to refund, oldest first, at most 100: `{providerPaymentId, orderId, reason, amountPaise, refundablePaise, recordedAt}`) and `counts.toRefund` (the full total). Adds `notVerified` (captures still `UNVERIFIED` an hour after they were recorded, oldest first, at most 100: `{providerPaymentId, orderId, amountPaise, recordedAt}`) and `counts.notVerified` (auditor N2). |
| `GET /api/v1/admin/delivery-quotes` | Admin, `no-store`. `{counts:{waiting,readyToSend,toRefund}, waiting:[…], readyToSend:[…]}`, each list oldest first, at most 100 (the counts are the full totals). `waiting` item: `{orderId, quoteVersion, quoteState, createdAt, deadline (heldUntil), buyerFirstName, city, pincode, zoneName, items:[{name,weight,quantity}], subtotalPaise, quote}`, where `quote` is the active quote `{deliveryPaise,totalPaise,payUrl,expireBy,send,sendAt,sendText,notified}` or null. `readyToSend` item: `{orderId, paidAt, buyerFirstName, city, pincode, zoneName, items, totalPaise, dispatchDate}`: every PAID order with `dispatchedAt` null. |
| `GET /api/v1/admin/orders` | Adds `quoteState`, `dispatch` (`{at,courier,tracking}` or null) and `endedCharge` (§5) to each order. |
| `POST /api/v1/admin/delivery-quotes/:orderId` | Admin guards plus `Idempotency-Key`. 200 quote with `notified` (true once the link has reached the buyer by SMS or email; read from the row, so a same-key replay answers the same). 400 `INVALID_INPUT`, 404, 409 `VERSION_CONFLICT`/`QUOTE_NOT_ALLOWED`/`ORDER_EXPIRED`/`QUOTE_CHANGED`/`QUOTE_IN_PROGRESS`/`QUOTE_CAP`/`ALREADY_PAID`/`STOCK_UNAVAILABLE`, 503 `PAYMENT_LINK_UNAVAILABLE`. |
| `POST /api/v1/admin/delivery-quotes/:orderId/notify` | Admin guards, audit, `{"version"}`. 200 `{sms,email}`. 409 `VERSION_CONFLICT`/`NOTIFY_LIMIT`, 503 `PAYMENT_LINK_UNAVAILABLE`. |
| `POST /api/v1/admin/delivery-quotes/:orderId/check` | Admin guards plus recheckAdmin. 200 `{outcome:"paid"\|"expired"\|"waiting"\|"review", endedCharge}`. 404, 503 `PAYMENT_UNCONFIRMED` or `DEPENDENCY_UNAVAILABLE`. |
| `POST /api/v1/admin/delivery-quotes/:orderId/cancel` | Admin, audit, `{"version","reason"}`. 200 `{orderId, quoteState:"CANCELLED", quoteEndReason, endedCharge}`, or 409 `QUOTE_NOT_ALLOWED`/`ALREADY_PAID`/`VERSION_CONFLICT`, 503. |
| `POST /api/v1/admin/orders/:id/dispatch` | Admin, audit, optional `{"courier","tracking"}` (each at most 60 characters, no control characters). 200 `{orderId, dispatch:{at,courier,tracking}}`, or 404, 409 `NOT_PAID`/`ALREADY_SENT`, 400. |
| `PATCH /api/v1/admin/delivery-zones/:id` | Adds the required `mode`. A charge is allowed only for FIXED (400). |

Error messages (the UI shows this text as it is):

| Code | Message |
| --- | --- |
| `VERSION_CONFLICT` | "This order changed since you opened it. Check the card and send again." |
| `QUOTE_NOT_ALLOWED` | "This order can't be changed now. It may already be paid, cancelled or expired." |
| `ORDER_EXPIRED` | "This order has expired. Nothing was charged." |
| `QUOTE_CHANGED` | "This request was already sent with different details. Check the card and send again." |
| `QUOTE_IN_PROGRESS` | "Please try again in 30 seconds." |
| `ALREADY_PAID` | "The customer has already paid for this order. Nothing was changed." |
| `STOCK_UNAVAILABLE` | "Not enough stock for that day. Pick a later day." |
| `PAYMENT_LINK_UNAVAILABLE` | "Razorpay couldn't make the payment link just now. Nothing was sent to the customer. Try again in a minute." |
| `PAYMENT_UNCONFIRMED` | "Razorpay couldn't be reached to check the payment. Try again in a minute." |
| `NOT_PAID` | "This order isn't paid yet, so it can't be marked as sent." |
| `ALREADY_SENT` | "This order is already marked as sent." |
| `QUOTE_LIMIT` | "You already have 2 orders waiting for the shop's delivery charge. Pay or cancel one first." |
| `QUOTE_ORDER` | "This order is paid with the link the shop sends. Open it from My orders." |
| `QUOTE_CAP` | "This order has had 20 delivery charges. Cancel it and ask the customer to order again." |
| `NOTIFY_LIMIT` | "The link has been sent 3 times. Copy it and send it to the customer yourself." |

### 11. State transitions

`quoteState` is null on FIXED orders. Paid and review states stay on `paymentState`.

| From | To | Trigger | Who |
| --- | --- | --- | --- |
| (new) | AWAITING_QUOTE | `POST /orders` in a QUOTE zone | Buyer |
| AWAITING_QUOTE | QUOTED (v1) | Quote | Admin |
| QUOTED (vN) | QUOTED (vN+1) | Re-quote; the old link is cancelled first | Admin |
| QUOTED, UNPAID | QUOTED, PAID | Verified link payment | Razorpay webhook, admin check, sweep |
| QUOTED, UNPAID | QUOTED, PAYMENT_REVIEW | A mismatch or a late payment | Same |
| AWAITING_QUOTE or QUOTED, UNPAID | EXPIRED | Deadline or link expiry | Sweep, webhook |
| AWAITING_QUOTE or QUOTED, UNPAID | CANCELLED | Cancel | Admin (with reason), buyer |
| PAID (any order) | sent (`dispatchedAt` set) | "Mark as sent" | Admin |

No route moves an order out of PAID, EXPIRED or CANCELLED. A refund keeps using the existing admin refund flow. A payment on a superseded link, or a second capture, never changes the order: it is recorded in `CommerceCapture` and refunded (§4). A QUOTED order can be left with no ACTIVE link (a stock 409 in B, or a cancel that succeeded before a failed create); it then waits for a new quote or ends at `heldUntil`. Meanwhile the buyer sees the waiting state with its deadline, never a dead Pay link, and the order keeps counting toward QUOTE_LIMIT.

### 12. Data (one additive migration, `…_delivery_quotes`)

**Transaction wrapping (auditor R15-5):** the PostgreSQL migration's SQL is wrapped in `BEGIN;` … `COMMIT;`. A failure then leaves only the failed `_prisma_migrations` row and no partial schema, so P3009 can be cleared in one step.
- **Proof before the push:** on a throwaway database at R15's migrations, force a failure in the last statement. Show that only the failed `_prisma_migrations` row remains, that the repair line clears it, and that `npm run db:migrate` then applies the migration. The proof also shows R15-shaped `CommerceRefund` rows validating under the new `orderId` FK, and each new CHECK refusing a bad row.
- **Going back to R15** after a failed R16 migration: Manual Deploy → "Deploy a specific commit", with the repair line still in the Start Command, never the Rollback button (docs/migration-recovery.md on codex/r15-runbook).
- **Repair line:** written in the style of `docs/migration-recovery.md` (codex/r15-runbook a09f2a4), checked on a throwaway database, and sent to master before the push. It takes Prisma's migration lock, `pg_advisory_xact_lock(72707369)`, so it waits for a running `migrate deploy` instead of racing it. Then, only while the attempt is recorded as neither finished nor rolled back, it marks it **applied** when `public."DeliveryQuote"` exists (the transaction committed but its record didn't finish: marking that rolled back would loop on P3018 and P3009), and **rolled back** otherwise, since a failure leaves nothing partial behind (auditor N3). It is rehearsed on a throwaway database in three cases: committed but not recorded, failed before `COMMIT`, and a healthy no-op:

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($q$public."DeliveryQuote"$q$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261211000200_delivery_quotes$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261211000200_delivery_quotes$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

**`DeliveryZone`:** add `mode`, backfilled, with a CHECK on the three values and the `FIXED` ↔ charge CHECK of §1.

**`CommerceOrder`:**
- `quoteState` `VARCHAR(16)` null, with a CHECK on the four values.
- `quoteVersion` `INT NOT NULL DEFAULT 0`, with CHECK `quoteVersion BETWEEN 0 AND 20`.
- `quoteEndReason` `VARCHAR(24)` null, with a CHECK on the four values of §5.
- `dispatchedAt`, `courierName` `VARCHAR(60)` and `trackingNumber` `VARCHAR(60)`, all null.
- CHECK `"quoteState" IS DISTINCT FROM 'AWAITING_QUOTE' OR "deliveryPaise" = 0`.
- CHECK `"dispatchedAt" IS NULL OR "paymentState" = 'PAID'`.

**New `DeliveryQuote`:**
- `id` UUID, `orderId` FK, and `version` `INT` with CHECK `version BETWEEN 1 AND 20`; unique `(orderId, version)`.
- `idempotencyKey` UUID unique, plus `intentHash`. The server compares both and the `orderId` (§3).
- `deliveryPaise` and `totalPaise`, with CHECK `totalPaise > 0 AND deliveryPaise BETWEEN 0 AND 500000`.
- `sendKind` `VARCHAR(8)` with CHECK in (`SOON`, `DATE`), and `sendAt`.
- `referenceId` unique, `linkId` unique and null, `shortUrl` `VARCHAR(255)`, `expireBy`.
- `state` `VARCHAR(12)` with CHECK in (`CREATING`, `CANCELLING`, `ACTIVE`, `CANCELLED`, `EXPIRED`, `PAID`, `FAILED`).
- `leaseUntil` and `leaseToken` UUID (§3 takeover check), `lastCheckedAt` (sweep), `notifyCount` `INT NOT NULL DEFAULT 0` with CHECK `BETWEEN 0 AND 3`, and `notifiedAt`, null until a send reaches the buyer (§3 step 5).
- `createdBy` (the admin uid) and `createdAt`.
- **Two partial unique indexes (M2):** `(orderId) WHERE state = 'CREATING'` and `(orderId) WHERE state IN ('CANCELLING','ACTIVE')`. Uniqueness is checked row by row, not at commit, so B marks the old row CANCELLED before the new one ACTIVE. One index over all three states would refuse every re-quote.

**CHECKs beyond the ones above (approved, master 11 Dec; mirrored on MySQL, §15):**
- `CommerceOrder_quote_end_reason`: EXPIRED needs `LINK_EXPIRED` or `NOT_CONFIRMED`, CANCELLED needs `NOT_DELIVERABLE` or `CUSTOMER_CANCELLED`, and every other state a null reason.
- `DeliveryQuote_link_when_live`: a row that isn't CREATING or FAILED has `linkId` and `shortUrl`.
- `DeliveryQuote_creating_has_lease`: a CREATING row has `leaseUntil` and `leaseToken`.
- `CommerceCapture_amount`: `amountPaise > 0`.
- `CommerceNotification_channel` (replaced): `WHATSAPP`, `WA_DISPATCH`, `WA_CLOSED`, `WA_SHOP_NEW`, or `WA_QUOTE_1` to `WA_QUOTE_20` (§7).

**New `CommerceCapture`:** one row for every captured payment id we learn of, append-only (H1).
- `providerPaymentId` `VARCHAR(80)` primary key, `orderId` FK, `amountPaise`, `currency`, `providerCreatedAt`, `recordedAt`.
- `reason` `VARCHAR(20)` with CHECK in (`APPLIED`, `DUPLICATE_CAPTURE`, `QUOTE_SUPERSEDED`, `MULTIPLE_CAPTURES`, `UNVERIFIED`).
- The app only inserts. The one allowed update moves an `UNVERIFIED` row to its final reason once, guarded by `WHERE reason = 'UNVERIFIED'` and audited: an `AdminAuditEvent` "Payment capture verified" with the payment id and the final reason. The actor is the admin for `/check`, or a fixed system actor, `payment-sweep` for the sweep and `payment-webhook` for a webhook, as `provisionAdmin.ts` does for its owner repair.
- **Why a separate table instead of one-to-many `CommercePayment` rows:** `CommercePayment`'s key is `orderId`, and R15's payment attempts, reconcile lease, review and refunds all look it up by order. Making it one-to-many would reopen that tested path. The new table leaves R15's model and tests as they are.

**`CommerceRefund`:** add `providerPaymentId` `VARCHAR(80)` null, FK to `CommerceCapture`. Its `orderId` FK moves from `CommercePayment` to `CommerceOrder`: an extra capture's order may have no `CommercePayment` row (a `QUOTE_SUPERSEDED` capture on an unpaid order).
- Null is R15's refund of the order's own payment, unchanged.
- Set, it refunds that extra capture: the amount is at most the capture's amount minus its refunds that haven't failed, and the capture's reason must be neither `APPLIED` nor `UNVERIFIED` (auditor N2).

**No rollback below R16 (M7; decided, master 11 Dec): fix forward.** Once R16's migration has run, never roll the API back below R16. The reasons:
- R15's `/payments/attempts` has no QUOTE_ORDER guard, so an AWAITING_QUOTE order could be paid at the sweets-only total.
- R15's zone PATCH can't send `mode`, so closing or opening a zone breaks the mode CHECK (500). The same holds on the MySQL line.

The release script already refuses an automatic Render rollback for a release with a migration. R16 ships as one release. Payments are off on live, so no quote order can exist before the payments go-live.

### 13. What stays off on live

- The order routes, every quote route **and the sweep** start only under the existing `ORDER_TEST_DATA` rule: a loopback PostgreSQL foundation with `rzp_test_` keys. Without it, the routes are 404 and no sweep timer runs. Live keeps `VITE_POSTGRES_CHECKOUT` off.
- R16 changes neither the test-key-only checks in `commercePayments.ts` and `commerceRefunds.ts` nor the environment rules.
- **Fix forward:** once R16's migration has run, the API is never rolled back below R16 (§12). This goes on the go-live checklist.
- Turning on live payments is the separate payments go-live. Before it, the go-live checklist needs:
  - the owner enters the live key id, key secret and webhook secret **in the hosting panel only**, never in chat or git;
  - the Razorpay webhook gets the `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired` and `payment_link.cancelled` events;
  - **an always-on server** (the Hostinger move) or a keep-awake. Render Free sleeps, but the sweep must run every 5 minutes and webhooks must answer within 5 s;
  - links the owner makes by hand in the Razorpay dashboard are not ours: their `payment.captured` gets 204 and a log line (L3), and they are reconciled by hand;
  - the zones are set in admin;
  - one **supervised test-mode Payment Link end-to-end on a test environment** before any live key: quote → pay → `payment_link.paid` webhook → PAID, plus one expiry. The owner types the test key id, key secret and webhook secret into the panel; no agent handles them. Any body difference found there updates the fixtures and this spec first.
  - in that run, what Razorpay does with a payment still in flight at `expire_by` (auditor N1): whether it is captured, and what the link and its webhooks then say.
- The WhatsApp templates stay off until the owner's Meta approval, as today.
- The shop alert stays off until the owner sets `SHOP_ALERT_WHATSAPP_TO` and `WHATSAPP_SHOP_ALERT_TEMPLATE` in the hosting panel, after Meta approves `shop_new_quote_order`.

### 14. Test plan (TDD; Postgres suites with a fake Razorpay `fetch`; tests never call Razorpay)

Every row below is RED first, or is caught by the named mutant. The fake provider records its calls in order, so a test can check which call came first.

| Risk | Test | Mutant it must catch |
| --- | --- | --- |
| Amount from the client | A quote body with `totalPaise`, and an order body with `deliveryPaise`: 400. The link amount the fake provider receives equals `subtotal + delivery`. | Link created with `deliveryPaise` only; with a body field |
| Link amount ≠ total | A paid event whose re-fetched link or payment amount differs: PAYMENT_REVIEW `AMOUNT_OR_CURRENCY`, no stock change, capture recorded. | Amount check removed; payload trusted without the re-fetch |
| Unsigned or replayed webhook | A bad signature: 400. The same event id and payload twice: one apply. The same id with a different payload: 409. | Signature check skipped; event dedupe removed |
| Notify only after B | The create call carries `notify` false for both channels. `notify_by/sms` (and `/email` with an email) comes after B commits. When B fails, there is no notify call. A notify failure leaves the link ACTIVE, `notified` false and `notifiedAt` null; the card says "Not sent yet" until "Send again" reaches the buyer (I-d). | `notify.sms` true at create; notify before B |
| Send again | The ACTIVE version: 200 and one notify call. A 4th press: 409 `NOTIFY_LIMIT`. An old version: 409. | The limit removed |
| Re-quote succeeds | v1 then v2: old row CANCELLED, new row ACTIVE, the order on v2. The provider sees cancel before create. | One partial index over all three states; cancel after create |
| Double quote | The same key and body: one create call and the same link. A different key on the same version: 409. Two concurrent quotes: one 200, one 409. | Version check removed |
| Same-key retry after success (I-d) | Replays the stored 200 with `notified` read from the row (true after a send reached the buyer, false before); no provider call, no notify call. | Version check before the key lookup; notify on a replay |
| Same key on another order | 409 `QUOTE_CHANGED`; nothing created. | Key bound to the body hash only |
| Idempotency lease | The same key and body during the 30 s lease: 409 `QUOTE_IN_PROGRESS`, one provider call. | The lease check removed |
| Lease takeover keeps the link | The first attempt stalls before B; a same-key retry after the lease adopts the link; the first attempt then reaches B and gets the stored result. No cancel call for that link. | B cancels a link that a row holds |
| 503 on cancel | During a re-quote the fake cancel times out: 503. `dispatchDate`, stock and the order are unchanged, the old row is ACTIVE again and its link payable, and the same key then succeeds. | Stock or `dispatchDate` moved in A; old row left CANCELLING |
| Old link paid during re-quote | The fake cancel answers 400 and the re-fetched link is `paid`: the order is PAID through the old quote (not `QUOTE_SUPERSEDED`), 409 `ALREADY_PAID`, no new link. A 400 with the link still `created`: 503 and nothing changes. | The paid-on-cancel branch ignored; the error text parsed instead of re-fetching |
| Unfinished rows without the key | (a) A link created, B never ran, no retry: the sweep adopts it and sends it. Or, when the order can't take it, cancels it. (b) A CANCELLING row: the sweep re-runs the cancel; a paid answer is applied as the valid quote. | The sweep skips CREATING rows; CANCELLING paid treated as superseded |
| Adopt only a live link (I-c) | A lost create reply: the same key's retry adopts the link by `reference_id`, one link in all. A found link for another amount, past its `expire_by`, or later than the row's `expireBy`: never adopted; it is cancelled and the row FAILED. An adopted link's `expire_by` becomes the row's `expireBy`, and the order's `heldUntil` and `expiresAt` follow it. | Adopt any link with the reference; keep the row's planned expiry |
| Recovery cancels first | With a CANCELLING row and a CREATING row, the provider sees the old link's cancel before any adopt or create. | Create or adopt before the cancel |
| Second payment id | A second captured id on a PAID order, and one on a REVIEW order: each recorded as `DUPLICATE_CAPTURE` with its id, the order unchanged, and refundable once through the extended refund route (receipt = refund id). | Second id dropped; refund above the capture amount |
| Two captured items (I-a) | A link with two `captured` items: both recorded. The earliest binds the `CommercePayment` in PAYMENT_REVIEW `MULTIPLE_CAPTURES` and is `APPLIED`; the other is `MULTIPLE_CAPTURES` and listed under "To refund". No stock change. An `authorized` item doesn't count. | Count all items; the latest binds; the bound capture listed to refund |
| Hold judged by Razorpay's time (QUOTE and FIXED) | A payment whose re-fetched `created_at` < `heldUntil`, found by the sweep after `heldUntil`: PAID when the units are still free; REVIEW `STOCK_UNAVAILABLE` when they were taken. `created_at` ≥ `heldUntil`: REVIEW `HOLD_EXPIRED`. The same three for a FIXED order. | Hold judged at apply time; judged by the webhook body's `created_at` |
| Late expiry keeps the CHECK | An expired event after `expiresAt`: the order expires, `heldUntil ≤` the old value, no CHECK error; the next sweep batch still runs. | `heldUntil = now` |
| Superseded link events | A late `expired` or `cancelled` event for a v1 link while v2 is ACTIVE: only the v1 row changes; the order stays QUOTED. | Expiry by any row of the order |
| Expired but paid | An `expired` event whose re-fetch shows `paid`: the payment is applied. | Expired event trusted without the re-fetch |
| Payment started before expiry (N1) | An `expired` event for the ACTIVE row: the row EXPIRED, the order still QUOTED, and the buyer sees no Pay link. A capture whose `created_at` is before `expireBy`, arriving before `heldUntil` while the link still reads `expired`: the order PAID. At `heldUntil` the sweep ends another such order `LINK_EXPIRED`; a capture after that is `QUOTE_SUPERSEDED` and the order stays unpaid. From `expireBy` the buyer's page shows EXPIRED with `LINK_EXPIRED`. A capture whose webhook never comes is found by the sweep's last look at `heldUntil` and pays the order. | The order ended at the expired event; a capture counted only on a `paid` link; the order ended without the last look |
| Link lifetime | SOON: `expire_by = now + 1 h`. DATE tomorrow: `sendAt` = tomorrow 14:00 IST, `expire_by ≤` 12:00 IST tomorrow and `≤ now + 24 h`. A Sunday date is accepted. A DATE choice close to now: never under 15 min. | A fixed 24 h |
| Quote after the hold | `now ≥ heldUntil` (before `expiresAt`): 409 `ORDER_EXPIRED`, no provider call. | Only `expiresAt` checked |
| Quote on a paid, expired or cancelled order | 409 `QUOTE_NOT_ALLOWED` / `ORDER_EXPIRED`, with no provider call. | The state check removed |
| Cancel during CREATING (I-b) | A buyer cancel lands between A and B: the CREATING row FAILED, B answers 409 `QUOTE_NOT_ALLOWED` (never `QUOTE_IN_PROGRESS`), the link cancelled, the order CANCELLED. | B skips the order re-check; a FAILED row answered as in progress |
| Buyer cancel after a lost create (I-3) | A create whose reply was lost leaves a CREATING row; after its lease, the buyer cancels: no `notify_by` call, the row FAILED, the link cancelled, the order CANCELLED. | The buyer's cancel adopts and sends the link |
| What was charged (U-2) | A capture on a replaced link, then a shop cancel: `/cancel`, `/check`, the buyer's order and the admin order all carry `endedCharge` `{amountPaise, refunded:false}`, then `refunded:true` after a full refund. An order with no capture: `null`. | "Nothing was charged" shown over a capture |
| Check payment, database down (I-5) | A database outage inside "Check payment" reaches the app's 503 `DEPENDENCY_UNAVAILABLE`, not `PAYMENT_UNCONFIRMED`. | Every error answered as Razorpay's |
| Re-quote cap | The 21st quote: 409 `QUOTE_CAP`. | The cap removed |
| Expiry | An expired event: EXPIRED, and another buyer can take the units at once. A payment on a superseded link: recorded `QUOTE_SUPERSEDED`, the order unchanged. The sweep expires AWAITING_QUOTE at 24 h. | Hold not ended; a superseded payment applied |
| Bounded 503 (I-e) | A paid event while the fetch times out: 503 inside 30 min of `created_at`; after that 204 and an `UNVERIFIED` capture, which `/check` or the sweep later applies. A fetch over 2 s counts as a timeout, and so do two fetches under 2 s each that pass the webhook's 3 s budget together. | 503 forever; no timeout; no shared budget |
| UNVERIFIED carries on (N2) | An `UNVERIFIED` capture is applied through the core: by `/check` with one "Payment capture verified" audit by that admin, or by the sweep with the actor `payment-sweep`. The row moves to `APPLIED` once, and a repeat changes nothing. Before that, a refund naming it is 409 `PAYMENT_UNAVAILABLE`, and "To refund" doesn't list it. An hour after it was recorded, Payment review lists it under "Not verified yet", until it is verified. | `ON CONFLICT DO NOTHING` stops the `UNVERIFIED` row; the refund route accepts `UNVERIFIED` |
| Not ours | `payment.captured` for a payment with no matching order or link: 204 and a log, no 503. | 503 for unknown payments |
| Malformed answers | Extra unknown fields still apply. A paid re-fetch missing `amount_paid` or `reference_id`: 503 inside the window, never REVIEW and never a 500. | A missing field sent to REVIEW; a crash |
| `short_url` host | A create answer whose `short_url` isn't `https://` on `rzp.io` or `razorpay.com`: 503, the link cancelled, nothing stored. | The host check removed |
| Capture not confirmed | The re-fetched payment is `authorized`, or the link has no captured item: the order stays unpaid and `/check` reports `waiting`. | Status check removed |
| Pay path bypass | `POST /payments/attempts` on a quote order: 409 `QUOTE_ORDER`. | The guard removed |
| Hoarding | A third open quote order: 409 `QUOTE_LIMIT`. Two concurrent third orders: one 201, one 409. | The limit removed; counted before R15's customer lock |
| Off without `ORDER_TEST_DATA` | Every quote route is 404, and no sweep timer starts. | Routes or sweep mounted unconditionally (R15's m12 survived) |
| Admin removed mid-request | An admin removed after the guard but before the write, on each quote route: 403, no provider call, no row. | `recheckAdmin` removed (R15's m11 survived) |
| Admin list | A PAID FIXED order with no `dispatchedAt` is in `readyToSend`; a sent one and an unpaid one are not. The counts match the full totals past 100. | `readyToSend` limited to QUOTE orders |
| End reasons | Each of the four ends sets its `quoteEndReason`, and the buyer's order shows it. | A reason left null |
| Shop alert | With both settings: one `WA_SHOP_NEW` row per new QUOTE order, addressed to the shop number, whose parameters hold no customer name or phone. With either unset: no row. A FIXED order: no row. | Alert enqueued while unset; customer name in the parameters |
| Quote messages (§7) | A buyer who ticked the `wa-v2` box gets one `WA_QUOTE_1` row at the quote and one `WA_QUOTE_2` at a re-quote, one `WA_DISPATCH` at "Mark as sent", and one `WA_CLOSED` when the shop cancels. The buyer's own cancel writes none, and a buyer who didn't tick the box gets none. The sender sends the current version with the link whole. A replaced version, and a `WA_CLOSED` for an order with a recorded capture, are FAILED `NOT_ELIGIBLE` with no Graph call. `WA_SHOP_NEW` goes to the shop's number. | A row for an unticked order; a replaced link sent; "nothing was charged" sent after a payment |
| Ownership | Another buyer's `GET /orders/:id` and cancel: 404. The admin routes without an admin, from a foreign origin or with a bad CSRF token: 403. | — |
| Migration | Fresh database, and a database at R15 with zones and orders: the backfill gives the right modes and earlier orders are unchanged. Refused by CHECK: charge without FIXED; AWAITING_QUOTE with delivery > 0; `quoteVersion` −1 or 21; an unknown `state`, `sendKind` or capture `reason`; a second CREATING row or a second CANCELLING/ACTIVE row for one order. | Backfill to FIXED for null charges; any CHECK or index dropped |
| Migration transaction (N3) | A forced failure in the last statement leaves only the failed `_prisma_migrations` row. The repair line clears it, migrate then applies the migration, and the line run again changes nothing. An attempt that committed while its record didn't finish: the repair line marks it applied, and migrate has nothing left to apply. The line waits while another session holds lock 72707369. On a healthy database the line changes nothing. R15-shaped refund rows validate under the new FK, and each new CHECK refuses a bad row. | `BEGIN`/`COMMIT` removed; a committed attempt marked rolled back; the lock removed |
| WhatsApp text | Unit tests for the templates' parameters (≤ 60 characters each where the sender limits them; the URL is unchanged). | — |

Plus the R15 suites unchanged, unit tests for the send-time constants in IST (across midnight), and a browser test of the panel and the checkout copy (Frontend, the Tester).

### 15. MySQL twin

Same name, on the Hostinger line after review:
- `mode`, `quoteState`, `sendKind`, `state` and `reason` are `VARCHAR` with CHECKs, as elsewhere on that line.
- The two partial unique indexes become two stored generated columns with unique indexes, as the owner-slot column does: `creatingOrderId = IF(state = 'CREATING', RTRIM(orderId), NULL)` and `openOrderId = IF(state IN ('CANCELLING','ACTIVE'), RTRIM(orderId), NULL)`. `RTRIM` is there because MariaDB refuses a plain `CHAR` column in that place, as for `defaultFor`. MySQL allows no cascade on a base column of a stored generated column, so the quote's order key is `RESTRICT` on update too.
- `IS DISTINCT FROM` becomes `NOT (… <=> …)`. `LEAST` and `ON DUPLICATE KEY UPDATE` replace their PostgreSQL forms. The capture upsert is a no-op only for a row with a final reason: an `UNVERIFIED` row goes on through the core to its guarded update, as on PostgreSQL (auditor N2).
- The `CommerceRefund.orderId` FK to `CommerceOrder`, `notifiedAt`, and every CHECK of §12, the extra ones included, are mirrored. The channel CHECK lists the 24 channels and compares bytes (`CAST(channel AS BINARY) IN (…)`), so case, padding, a leading zero and a final newline are refused; the column keeps its collation. It uses no regex: the engines' regex libraries differ, and MySQL's `$` also matches before a final newline (master, 12 Dec).
- The sweep's `FOR UPDATE SKIP LOCKED` works on MySQL 8.0 and MariaDB 10.6+.
- The zone read uses `LOCK IN SHARE MODE`, as in the R15 twin.
- `referenceId`, `linkId`, `idempotencyKey` and `providerPaymentId` are `utf8mb4_bin`.
- The copy tool copies `DeliveryZone`. It skips `DeliveryQuote` and `CommerceCapture` along with the other commerce tables.
- **Repair:** MySQL commits each DDL statement on its own, so `BEGIN`/`COMMIT` gives no atomicity there. The twin's migration is ten statements, each one whole change. `server/prisma/repair/20261211000200_delivery_quotes.sql` (branch `codex/mysql-delivery-quotes`, `be5181a`) first takes `GET_LOCK('prisma_migrate', 10)` in its session and holds it to the end (auditor N3). It changes nothing unless the migration has one failed attempt, no applied one, and empty `DeliveryQuote` and `CommerceCapture` tables. It then undoes only what exists and marks the attempt rolled back. The operator steps are in docs/MYSQL_MIGRATION_PLAN.md, "Failed R16 migration". Its rehearsal on MySQL 8.0 and MariaDB 10.11 is still to run.

## Boundaries (deltas only)

- **Always:** the server computes every amount; Razorpay data is re-fetched before money changes state; one transaction per state change with the order locked; an audit row for every admin money action.
- **Decided by master (11 Dec):** `applyCapture`'s hold is judged by the re-fetched payment's `created_at` for every order, and every captured payment id is recorded (§4).
- **Ask master first:** the Razorpay webhook event list in the dashboard; any other change to `applyCapture`'s checks; the new WhatsApp template names.
- **Never:** charge for the sweets and the delivery separately; take an amount from the client; send live keys or the webhook secret anywhere but the hosting panel; publish the policy wording before master says so.

## Implementation preconditions

- **Checked against Razorpay's docs on 11 Dec 2026**, and folded into §3 and §4 above. Cite these pages again in the code review:
  - https://razorpay.com/docs/api/payments/payment-links/create-standard (`reference_id` unique, at most 40 characters; `expire_by` in Unix seconds, at least 15 minutes ahead, at most six months; `accept_partial` defaults to false; `notify`, `customer`, `reminder_enable`)
  - https://razorpay.com/docs/api/payments/payment-links/cancel-standard (only a `created` link cancels; a paid, partially paid or expired link gets a 400)
  - https://razorpay.com/docs/api/payments/payment-links/fetch-id-standard (status values `created`, `partially_paid`, `expired`, `cancelled`, `paid`; `amount_paid`; `payments` null until a capture)
  - https://razorpay.com/docs/api/payments/payment-links/fetch-all-standard (the `reference_id` filter)
  - https://razorpay.com/docs/webhooks/payment-links/ and https://razorpay.com/docs/payments/payment-links/subscribe-to-webhooks (the four `payment_link.*` events and what each payload contains)
- **Still not stated in the docs, so the design tolerates both answers:**
  - whether a `reference_id` frees up after a cancel or an expiry (the versioned id never reuses one);
  - whether link payments are always auto-captured (only `captured` counts);
  - whether `payment.captured` also fires for link payments (both paths reach one apply);
  - when a link's `order_id` is populated (not used).
- **Fixtures (decided, master 11 Dec):** the fake provider's bodies follow the documented samples on those pages. No agent records real bodies; the supervised test-mode run in §13 checks them before live keys.
- R15 is live, and R16 branches from its tip.

## Out of scope (deferred)

- Weight-based charges; free delivery above an amount.
- Refunding a difference, or partial refunds tied to a re-quote. Refunds stay with the existing admin flow.
- Cash on delivery; split parcels.
- The expected delivery window in account order details (still deferred from R15).
- Correcting a "Sent" record (R17 candidate; "Sent" can't be undone in V1); arrival windows for QUOTE orders.
- Remaining stock per send day on the quote card. V1 relies on the Tomorrow default and the STOCK_UNAVAILABLE text.
- The shop alert by email (waits for the Hostinger move, §7).
- Live Razorpay keys (the payments go-live).
- A per-day cap on held units for quote orders (L9). The admin cancel is the control; add the cap only if it is abused.

## Decided (master, 11 Dec)

1. **Hold lengths:** 24 h for the shop to quote, then at most 24 h to pay. The auditor's M8 shortens the pay window for earlier send times (§3 constants).
2. **Open-quote limit:** 2 per customer.
3. **Stock on the send day:** the stock moves to the send day, and a shortfall is 409 STOCK_UNAVAILABLE. The admin fixes it by picking another day or adjusting stock. "In 30 minutes" is a same-day send and uses today's stock like any other order, with no bypass.
4. **"Mark as sent":** for every paid order (FIXED, QUOTE and local-slot alike): one admin action and one "on the way" message for all. §6 already says so.
5. **Payment methods:** every method enabled on the Razorpay account, the same as the main checkout. The owner can narrow them in the Razorpay dashboard later.
6. **I-d:** the row stores `notifiedAt`. While it is null the card shows "Not sent yet" and "Send again"; a replay answers from the row.
7. **Order total in one function** (master, 12 Dec, for R17's coupons): items, then delivery, then the payment amount, so a discount can go in before the payment amount.
