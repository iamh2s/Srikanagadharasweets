# Spec delta: the shop confirms the delivery charge (R16)

Status: approved by master (11 Dec 2026, under the owner's standing word), pending the auditor's money-path review of §3–§5 and §12–§14. No code before that review and R15 being live.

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
  | After a quote | the link's `expire_by` + 10 min (a grace for a payment started just before expiry) | `expire_by` + 30 min |

  The window CHECK `createdAt < heldUntil < expiresAt` holds in every state.
- **Releasing the hold:** expiry releases stock by time, as today. A cancel or an expiry event sets `heldUntil = now` (≥ `createdAt`, < `expiresAt`), so the units free up at once.
- **Open-order limit:** at most 2 open quote orders (AWAITING_QUOTE, or QUOTED and unpaid) per customer. A third is 409 QUOTE_LIMIT. This stops one account from holding stock for 48 hours by repeated orders.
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
  - the client reuses the same key after a network error or a 502;
  - the client makes a new key when any field changes; the old key with a changed body is 409 QUOTE_CHANGED;
  - a retry while the first attempt still holds its 30 s lease is 409 QUOTE_IN_PROGRESS, "Please try again in 30 seconds."
- **Guards:** adminOnly, same origin, X-SKS-Auth, CSRF, then recheckAdmin, as for offer writes.
- **Send choices:** the admin UI's "In 30 minutes" sends `SOON` (send at now + 30 min, IST today). "Tomorrow", "In 2 days" and "Pick a date" send `DATE`, from tomorrow up to 30 days ahead in IST.
- **Validation:** `deliveryPaise` is an integer from 0 to 500000. Any `totalPaise` or `subtotalPaise` field in the body is 400.

The server:
1. **Transaction A.**
   1. Lock the order `FOR UPDATE`.
   2. Require `quoteState` AWAITING_QUOTE or QUOTED, `paymentState` UNPAID, and not past `expiresAt`. Otherwise 409 QUOTE_NOT_ALLOWED, or 409 ORDER_EXPIRED.
   3. Require `version = quoteVersion`, else 409 VERSION_CONFLICT.
   4. An Idempotency-Key that was already used:
      - same body hash: return the stored result (no new link);
      - different body: 409 QUOTE_CHANGED.
   5. If the send day (IST) differs from `dispatchDate`, move the order's stock to that day: lock that day's `InventoryDay` rows `FOR UPDATE`, re-check stock against the other open holds, and update `dispatchDate`. A shortfall is 409 STOCK_UNAVAILABLE.
   6. Insert a `DeliveryQuote` row in state CREATING with `referenceId = <orderId>:<version+1>`, a 30 s lease and `deliveryPaise`. The row's `totalPaise = subtotalPaise + deliveryPaise` is computed by the server only.
   7. Mark the order's current ACTIVE quote, if any, as CANCELLING.
2. **Cancel the old link.** If there is a previous ACTIVE link, call Razorpay's cancel first.
   - Razorpay cancels only a link in the `created` state. Any other answer is a 400 error. The server does not parse the error text: after any 400 it re-fetches the old link (`GET /v1/payment_links/:id`) and acts on its `status`:
     - `paid` or `partially_paid`: apply or review that payment (§4), mark the new row FAILED, and answer 409 ALREADY_PAID.
     - `cancelled` or `expired`: the old link is dead, so carry on.
     - `created` (for example Razorpay's "an update is already in progress"): 502 PAYMENT_LINK_UNAVAILABLE.
   - Any other provider error: 502 PAYMENT_LINK_UNAVAILABLE. The new row stays CREATING until its lease ends, and nothing about the order changes.
3. **Create the Payment Link.**
   - Fields:
     - `amount = totalPaise`, `currency = INR`, and `accept_partial = false` sent explicitly (it is also the default)
     - `reference_id = referenceId` (at most 40 characters; `<uuid>:<version>` fits up to version 999), with notes holding the order id and the version
     - `expire_by = now + 24 h`, in Unix seconds (Razorpay needs at least 15 minutes ahead and at most six months)
     - `reminder_enable = false`: the shop sends its own messages
     - `description` naming the order
   - Notify: `customer` and `notify {sms, email}` use the **buyer's checkout profile** phone and email, never the delivery address contact (a gift's contact is the receiver). The contact is sent as `+91` plus 10 digits; Razorpay accepts 8 to 14 characters including the country code. `notify.sms` is always true; `notify.email` is true only when the buyer's profile has an email. If the buyer opted in and WhatsApp is enabled, the WhatsApp message (§7) goes as well.
   - A provider error is 502 PAYMENT_LINK_UNAVAILABLE.
4. **Transaction B.**
   1. Lock the order again.
   2. Require the row still CREATING with its lease held. Otherwise 409 QUOTE_IN_PROGRESS, and the link is cancelled.
   3. Store the link id, short URL and `expire_by`, and mark the row ACTIVE.
   4. Mark the previous row CANCELLED.
   5. Update the order: `deliveryPaise`, `totalPaise`, `quoteState = QUOTED`, `quoteVersion + 1`, `heldUntil` and `expiresAt` (§2).
   6. Write one audit row "Delivery quote sent" with the order id and the detail "N paise, send SOON|date".
   7. Enqueue the quote message (§7).
5. **Response:** 200 with the quote: `{orderId, version, deliveryPaise, totalPaise, payUrl, expireBy, send, sendAt, sendText}`. `sendText` is the server-made phrase the customer reads ({{7}} in §7, e.g. "today, within 30 minutes"); the admin card shows the same text.

**Recovery:** a retry with the same Idempotency-Key after a crash finds the CREATING row. Once its lease has ended, the server fetches Razorpay's links with the `reference_id` query parameter of `GET /v1/payment_links`:
- a link exists: adopt it (transaction B);
- no link: create one.

Razorpay requires a unique `reference_id`, and a second create with one already used fails with 400 "payment link creation with reference ID already attempted". So a second link for the same quote version cannot be created; on that error the server runs the same fetch-and-adopt step.

**One active link per order:** a partial unique index on `DeliveryQuote(orderId) WHERE state IN ('CREATING','CANCELLING','ACTIVE')`, with only one CREATING row allowed. A second concurrent quote gets 409 QUOTE_IN_PROGRESS.

### 4. Payment

`POST /webhooks/razorpay` (the existing route, signature checked against `RAZORPAY_WEBHOOK_SECRET`, the event id required) now also accepts `payment_link.paid`, `payment_link.partially_paid`, `payment_link.expired` and `payment_link.cancelled`. Per Razorpay, the paid payloads contain `payment_link`, `order` and `payment` entities; the expired and cancelled ones contain `payment_link` only. `payment_link.partially_paid` cannot happen with `accept_partial = false`; if it ever arrives, the order goes to PAYMENT_REVIEW (`AMOUNT_OR_CURRENCY`) through the same re-fetch.

For `payment_link.paid`:
1. Find the quote by the payload's `reference_id`. Not found: 204 (not ours). Still CREATING: 503 so Razorpay retries.
2. Do not trust the payload. **Re-fetch** the link (`GET /v1/payment_links/:id`) from Razorpay. Its `payments` list is null until a payment is captured; each item carries `payment_id`, `plink_id`, `amount` and `status`. Then fetch that payment (`GET /v1/payments/:payment_id`), taking the id from the re-fetched link, not from the payload.
3. Require all of these:
   - the link id equals the stored link id
   - `reference_id` matches the stored one
   - the link status is `paid`
   - `amount` = `amount_paid` = `quote.totalPaise` = `order.totalPaise`
   - currency INR
   - exactly one item in the link's `payments`, with `status` `captured` and `plink_id` equal to the link id
   - the fetched payment's `status` is `captured`, its `amount` equals the total, and its currency is INR. Razorpay's docs don't state outright that link payments are auto-captured (their samples show `captured`), so a payment that is only `authorized` is not PAID: the check and the sweep look again later.
   - The link's own `order_id` is not used: it appears in Razorpay's samples but not in the documented field list.
4. **Apply in one transaction** with the shared core of `applyCapture`:
   - lock the order;
   - create the order's `CommercePayment` row now (state CAPTURED, `providerPaymentId`, and `providerOrderId` = the fetched payment's `order_id`, or the link id when the payment has none), then store the event id (`CommercePaymentEvent`, deduplicated by `X-Razorpay-Event-Id` and the payload hash);
   - check the hold and the stock, decrement the stock, and mark the order PAID;
   - mark the quote PAID.
5. **Review outcomes:**
   - a quote that isn't ACTIVE (CANCELLED or EXPIRED), a mismatch, or a capture past `heldUntil`: PAYMENT_REVIEW, with `reviewReason` `QUOTE_SUPERSEDED`, `AMOUNT_OR_CURRENCY` or `HOLD_EXPIRED`. Money received there is refunded through the existing admin refunds.
6. **Duplicates:**
   - the same event id with the same payload: 204, no change;
   - the same event id with a different payload: 409 EVENT_CONFLICT;
   - a second paid event for an already PAID order: no change.

`payment.captured` for a link's payment: Razorpay's Payment Links pages don't say whether it also fires, so the design works either way. Its `order_id` matches a `CommercePayment` only after step 4. Before that it gets the existing 503, Razorpay retries, and the retry is then a duplicate. Both events reach the one apply path, so whichever arrives first wins.

**Parsing Razorpay bodies (decided, master 11 Dec).** Every Razorpay body (webhook, link fetch, payment fetch, cancel and create answers) is parsed leniently: strict on the fields we rely on (ids, `amount`, `amount_paid`, `currency`, `status`, `reference_id`, `payments[].payment_id` / `plink_id`), and unknown or extra fields ignored. A missing or malformed relied-on field never crashes the handler: for a payment it means PAYMENT_REVIEW, and for a create, cancel or fetch it is treated as a provider error (502), with nothing changed.

**Admin fallback.** `POST /admin/delivery-quotes/:orderId/check` (admin guards) fetches the active link:
- paid: apply as above;
- expired or cancelled: expire as in §5;
- otherwise: report the status.

**Sweep.** A sweep job runs every 5 minutes, in batches of 10, using `FOR UPDATE SKIP LOCKED`. It covers missed webhooks:
- ACTIVE quotes past `expire_by` + 10 min are checked the same way;
- AWAITING_QUOTE orders past `heldUntil` are expired.

### 5. Expiry and cancellation

| Trigger | Who | Result |
| --- | --- | --- |
| `payment_link.expired`, or the sweep after `expire_by` | Razorpay or the server | Quote EXPIRED. Order `quoteState = EXPIRED`, `heldUntil = now`. "Not completed" message (§7). |
| No quote by `createdAt + 24 h` | Sweep | Order EXPIRED, hold released, message sent. |
| Shop cancels: `POST /admin/delivery-quotes/:orderId/cancel` `{"version","reason":"NOT_DELIVERABLE"\|"CUSTOMER_ASKED"}` | Admin, with audit | Cancel the active link at Razorpay first. If it turns out paid: 409 ALREADY_PAID, payment applied. Then order CANCELLED, `heldUntil = now`, message sent. |
| Customer cancels: `POST /orders/:id/cancel` | The signed-in buyer, own order, CSRF | Allowed while AWAITING_QUOTE, or QUOTED and unpaid. Same steps as the shop cancel, without a message. |
| `payment_link.cancelled` | Razorpay | 204. Our own cancels already recorded it. An unexpected cancel of an ACTIVE link is treated like an expiry. |

Each end sets `quoteEndReason`, which the buyer's order page shows:

| `quoteEndReason` | Set by | Buyer sees |
| --- | --- | --- |
| `LINK_EXPIRED` | Link expiry | "The payment link expired. Nothing was charged." |
| `NOT_CONFIRMED` | No quote within 24 h | "The shop couldn't confirm the delivery charge in time. Nothing was charged." |
| `NOT_DELIVERABLE` | Admin cancel | "The shop can't deliver to this address. Nothing was charged." |
| `CUSTOMER_CANCELLED` | Buyer cancel, or admin cancel with `CUSTOMER_ASKED` | "You cancelled this order. Nothing was charged." |

### 6. Sent

`POST /api/v1/admin/orders/:id/dispatch`:
- **Body:** `{"courier"?, "tracking"?}`, each at most 60 printable characters.
- **Guards:** admin guards and audit "Order sent".
- **Which orders:** every PAID order: FIXED, QUOTE and local-slot alike. One admin action and one "on the way" message for all.
- **Effect:** sets `dispatchedAt`, `courierName` and `trackingNumber`, and enqueues the dispatch message.
- **Errors:** 409 NOT_PAID; 409 ALREADY_SENT on a second press. "Sent" can't be undone in V1 (corrections are an R17 candidate).

### 7. Messages

The existing `CommerceNotification` sender sends these. Each message goes out only while `WHATSAPP_ORDER_MESSAGES` is on and the order has an opt-in. For a QUOTE order the opt-in label becomes `wa-v2`, whose text covers the charge, the link and dispatch updates.
- The channel names are `WA_QUOTE_<version>` (one row per quote version), `WA_DISPATCH` and `WA_CLOSED`.
- Each template name gets its own environment variable, next to `WHATSAPP_TEMPLATE_NAME`.
- **Fallback until the owner's Meta setup is done:** Razorpay's notify carries the link by SMS, and by email when the buyer has one (§3), the admin page shows the link with a Copy button, and the buyer's account order page shows "Pay ₹total".

Template text for the owner to submit to Meta later (Utility category, English; every variable comes from the order on the server):

**`delivery_quote`**
> Hello {{1}}, the shop has confirmed the delivery for your Kanagadhara Sweets order {{2}}. Sweets ₹{{3}} + delivery ₹{{4}} = total ₹{{5}}. Pay once with this secure Razorpay link: {{6}}. We will send your parcel {{7}}. The link is valid until {{8}}. Nothing is charged until you pay.

Examples: {{7}} "today, within 30 minutes" or "on 12 December 2026"; {{8}} "12 December 2026, 3:40 pm IST".

**`order_on_the_way`**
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
  - It stays off unless `SHOP_ALERT_WHATSAPP_TO` (the shop's number, set in the hosting panel) and `WHATSAPP_SHOP_ALERT_TEMPLATE` are both set; both arrive with the owner's Meta setup. While it's off, no row is enqueued, and V1 works with the nav count alone.
  - The message carries no customer name or phone: only the order number, the sweets amount, the PIN and the deadline.

### 8. Policy wording (draft; not published until master says so)

**Shipping policy, "Delivery charges":**
> For most PIN codes the delivery charge is shown at checkout and included in the total you pay. For some places the shop confirms the delivery charge before you pay. You place the order without paying. Within 24 hours the shop sends you the delivery charge, the full total and a secure Razorpay payment link on WhatsApp, or by SMS and email. You pay once, the full total, from that link or from My orders. Nothing is charged until you pay. If the shop doesn't confirm the delivery charge within 24 hours, the link expires (after 24 hours) or the shop cannot deliver, the order is cancelled and nothing is charged.

**Terms, "Orders that need a delivery quote":**
> For these orders the price is confirmed only when the shop sends the total with its delivery charge. Your order is accepted when you pay that total. Until then you may cancel from your account, and the shop may decline an order it cannot deliver. The shop never charges a delivery charge separately after you pay.

### 9. UI contract (Frontend implements after R15)

- **Checkout** (signed in only):
  - For `mode: "QUOTE"` there is no "Total" before the quote. The review shows "Sweets ₹X" and "Delivery: confirmed by the shop", then the copy in §2. The button reads "Place order (no payment now)". There is no Razorpay checkout.
  - The WhatsApp box uses the `wa-v2` label: "Send me the delivery charge, payment link and order updates on WhatsApp."
  - After a 201 the cart clears and the page shows the heading "Order NNN placed. Waiting for the shop's delivery charge (by <quoteDeadline>)", with focus on that heading.
- **Account order page** (`GET /orders/:id`):
  - AWAITING_QUOTE: "Waiting for the shop's delivery charge" and `quoteDeadline`.
  - QUOTED and unpaid: the breakup, "We will send it <sendText>", a "Pay ₹total" link to `payUrl` (same tab), "Valid until …", and Cancel.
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
  2. **"Paid, ready to send"**: every PAID order with no `dispatchedAt` (FIXED, QUOTE and local alike). Each card has optional courier and tracking fields and the button "Mark as sent and tell the customer", whose accessible name includes the order number. No confirm.
- **409 handling per code:** VERSION_CONFLICT or QUOTE_CHANGED reloads the card and keeps the typed values; a card that is gone (paid, expired, cancelled) moves focus to a panel status line; STOCK_UNAVAILABLE keeps the form open. Every error shows the server's message text (§10).
- **Links:** the UI renders `payUrl` only when it starts with `https://`.
- **Zone page:** a three-option mode radio, "Fixed charge" / "Shop confirms" / "Closed"; the charge field shows only for Fixed. This R15 form change and the R16 server ship together.
- **Everywhere:** keyboard reachable, labelled fields, 44 px targets, reduced motion respected. At 320 px everything is one column and the long link wraps.

### 10. Contract rows (for docs/api-contracts.md when implemented)

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/pincodes/:pincode` | Adds `mode` `FIXED`\|`QUOTE`\|`CLOSED`. QUOTE: `serviceable:true`, `chargePaise:null`, `slots:"quote"`. |
| `GET /api/v1/delivery/slots` | QUOTE zone: `[{id:"quote",date}]`. |
| `POST /api/v1/orders` | `slotId` adds `quote`. 201 with `quoteState:"AWAITING_QUOTE"`, `deliveryPaise:0`, `quoteDeadline`. Signed in only. 409 `SLOT_UNAVAILABLE`, `DELIVERY_UNAVAILABLE`, `QUOTE_LIMIT`. |
| `GET /api/v1/orders/:id`, `GET /api/v1/orders` | Add `quoteState`, `quoteDeadline` (while AWAITING_QUOTE, else null), `quote` (`{deliveryPaise,totalPaise,payUrl,expireBy,send,sendAt,sendText}` while QUOTED and unpaid, else null), `quoteEndReason` (EXPIRED or CANCELLED, else null) and `dispatch` (`{at,courier,tracking}` or null). Status adds `AWAITING_QUOTE` and `CANCELLED`. |
| `POST /api/v1/orders/:id/cancel` | Buyer only, CSRF. 200, or 409 `QUOTE_NOT_ALLOWED` / `ALREADY_PAID`, 404. |
| `POST /api/v1/payments/attempts` | 409 `QUOTE_ORDER` for a quote order. |
| `POST /api/v1/webhooks/razorpay` | Adds the `payment_link.*` events (§4). 400 `INVALID_SIGNATURE`/`INVALID_INPUT`, 409 `EVENT_CONFLICT`, 503 retry, 204 otherwise. |
| `GET /api/v1/admin/delivery-quotes` | Admin, `no-store`. `{counts:{waiting,readyToSend}, waiting:[…], readyToSend:[…]}`, each list oldest first, at most 100 (the counts are the full totals). `waiting` item: `{orderId, quoteVersion, quoteState, createdAt, deadline (heldUntil), buyerFirstName, city, pincode, zoneName, items:[{name,weight,quantity}], subtotalPaise, quote}`, where `quote` is the active quote `{deliveryPaise,totalPaise,payUrl,expireBy,send,sendAt,sendText}` or null. `readyToSend` item: `{orderId, paidAt, buyerFirstName, city, pincode, zoneName, items, totalPaise, dispatchDate}`: every PAID order with `dispatchedAt` null. |
| `GET /api/v1/admin/orders` | Adds `quoteState` and `dispatch` (`{at,courier,tracking}` or null) to each order. |
| `POST /api/v1/admin/delivery-quotes/:orderId` | Admin guards plus `Idempotency-Key`. 200 quote. 400 `INVALID_INPUT`, 404, 409 `VERSION_CONFLICT`/`QUOTE_NOT_ALLOWED`/`ORDER_EXPIRED`/`QUOTE_CHANGED`/`QUOTE_IN_PROGRESS`/`ALREADY_PAID`/`STOCK_UNAVAILABLE`, 502 `PAYMENT_LINK_UNAVAILABLE`. |
| `POST /api/v1/admin/delivery-quotes/:orderId/check` | Admin. 200 `{outcome:"paid"\|"expired"\|"waiting"\|"review"}`. 502 `PAYMENT_UNCONFIRMED`. |
| `POST /api/v1/admin/delivery-quotes/:orderId/cancel` | Admin, audit. 200, or 409 `QUOTE_NOT_ALLOWED`/`ALREADY_PAID`/`VERSION_CONFLICT`, 502. |
| `POST /api/v1/admin/orders/:id/dispatch` | Admin, audit. 200, or 409 `NOT_PAID`/`ALREADY_SENT`, 400. |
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

No route moves an order out of PAID, EXPIRED or CANCELLED. A refund keeps using the existing admin refund flow.

### 12. Data (one additive migration, `…_delivery_quotes`)

- **`DeliveryZone`:** add `mode` (backfilled; CHECK on the known values; the `FIXED` ↔ charge CHECK in §1).
- **`CommerceOrder`:** add these columns, all nullable or defaulted:
  - `quoteState` `VARCHAR(16)`, with a CHECK on the four values
  - `quoteVersion` `INT DEFAULT 0`
  - `dispatchedAt`
  - `courierName` `VARCHAR(60)`
  - `trackingNumber` `VARCHAR(60)`
  - `quoteEndReason` `VARCHAR(24)`, with a CHECK on the four values of §5

  Plus the CHECKs `quoteState <> 'AWAITING_QUOTE' OR deliveryPaise = 0` and `(dispatchedAt IS NULL) OR paymentState = 'PAID'`.
- **New `DeliveryQuote` table:**
  - `id` UUID
  - `orderId` FK
  - `version`
  - `idempotencyKey` (unique) and `intentHash`
  - `deliveryPaise` and `totalPaise`
  - `sendKind` `SOON`|`DATE`, `sendAt`
  - `referenceId` (unique)
  - `linkId` (unique, nullable) and `shortUrl` (`VARCHAR(255)`)
  - `expireBy`
  - `state` `CREATING`|`CANCELLING`|`ACTIVE`|`CANCELLED`|`EXPIRED`|`PAID`|`FAILED`
  - `leaseUntil`
  - `createdBy` (the admin uid) and `createdAt`

  Constraints: unique `(orderId, version)`; the partial unique index of §3; CHECK `totalPaise > 0 AND deliveryPaise BETWEEN 0 AND 500000`.
- **Rollback:** R15 code ignores the new columns and reads QUOTE zones as closed. Quote orders created by R16 stay unpaid and expire by time under R15.

### 13. What stays off on live

- The order routes, and with them every quote route, mount only under the existing `ORDER_TEST_DATA` rule: a loopback PostgreSQL foundation with `rzp_test_` keys. Live keeps `VITE_POSTGRES_CHECKOUT` off.
- R16 changes neither the test-key-only checks in `commercePayments.ts` and `commerceRefunds.ts` nor the environment rules.
- Turning on live payments is the separate payments go-live. Before it, the owner must:
  - enter the live key id, key secret and webhook secret **in the hosting panel only**, never in chat or git;
  - add the `payment_link.paid`, `payment_link.expired` and `payment_link.cancelled` events to the Razorpay webhook;
  - set the zones in admin;
  - run one **supervised test-mode Payment Link end-to-end on a test environment** before any live key: quote → pay → `payment_link.paid` webhook → PAID, plus one expiry. The owner types the test key id, key secret and webhook secret into the panel; no agent handles them. Any body difference found there updates the fixtures and this spec first.
- The WhatsApp templates stay off until the owner's Meta approval, as today.
- The shop alert stays off until the owner sets `SHOP_ALERT_WHATSAPP_TO` and `WHATSAPP_SHOP_ALERT_TEMPLATE` in the hosting panel, after Meta approves `shop_new_quote_order`.

### 14. Test plan (TDD; Postgres suites with a fake Razorpay `fetch`; tests never call Razorpay)

Every row below is RED first, or is caught by the named mutant.

| Risk | Test | Mutant it must catch |
| --- | --- | --- |
| Amount from the client | A quote body with `totalPaise`, and an order body with `deliveryPaise`: 400. The link amount the fake provider receives equals `subtotal + delivery`. | Link created with `deliveryPaise` only; with a body field |
| Link amount ≠ total | A paid event whose re-fetched link or payment amount differs: PAYMENT_REVIEW `AMOUNT_OR_CURRENCY`, no stock change. | Amount check removed; payload trusted without the re-fetch |
| Unsigned or replayed webhook | A bad signature: 400. The same event id and payload twice: one apply. The same id with a different payload: 409. | Signature check skipped; event dedupe removed |
| Double quote | The same Idempotency-Key: one provider create call and the same link. A different key on the same version: 409. Two concurrent quotes: one 200, one 409. A re-quote: the provider sees cancel before create. | Version check removed; cancel after create |
| Quote on a paid, expired or cancelled order | 409 `QUOTE_NOT_ALLOWED` / `ORDER_EXPIRED`, with no provider call. | The state check removed |
| Expiry | An expired event: EXPIRED, and another buyer can take the units at once. A payment after expiry: REVIEW `QUOTE_SUPERSEDED`/`HOLD_EXPIRED`. The sweep expires AWAITING_QUOTE at 24 h. | `heldUntil` not reset; a superseded quote accepted |
| Pay path bypass | `POST /payments/attempts` on a quote order: 409 `QUOTE_ORDER`. | The guard removed |
| Old link paid during re-quote | The fake cancel answers 400 and the re-fetched link is `paid`: the order is PAID, 409 `ALREADY_PAID`, and no new link. A 400 with the link still `created`: 502 and nothing changes. | The paid-on-cancel branch ignored; the error text parsed instead of re-fetching |
| Capture not confirmed | The re-fetched payment is `authorized`, or the link has no captured item: the order stays unpaid and the check reports `waiting`. | Status check removed |
| Crash recovery | The provider created the link but transaction B didn't run: a retry adopts the link found by `reference_id`. | A second create on retry |
| Hoarding | A third open quote order: 409 `QUOTE_LIMIT`. | The limit removed |
| Admin list | A PAID FIXED order with no `dispatchedAt` is in `readyToSend`; a sent one and an unpaid one are not. The counts match the full totals past 100. | `readyToSend` limited to QUOTE orders |
| End reasons | Each of the four ends sets its `quoteEndReason`, and the buyer's order shows it. | A reason left null |
| Lenient parsing | Razorpay bodies with extra unknown fields still apply; a paid body missing `amount_paid` or `reference_id` gives PAYMENT_REVIEW, not a 500. | The parser made strict on extra fields; a missing field crashes |
| Shop alert | With both settings: one `WA_SHOP_NEW` row per new QUOTE order, addressed to the shop number, whose parameters hold no customer name or phone. With either unset: no row. A FIXED order: no row. | Alert enqueued while unset; customer name in the parameters |
| Idempotency lease | The same key and body again during the 30 s lease: 409 `QUOTE_IN_PROGRESS`, one provider call. | The lease check removed |
| Ownership | Another buyer's `GET /orders/:id` and cancel: 404. The admin routes without an admin, from a foreign origin or with a bad CSRF token: 403. | — |
| Migration | Fresh database, and a database at R15 with zones and orders: the backfill gives the right modes, earlier orders are unchanged, and the CHECKs refuse charge-without-FIXED and AWAITING_QUOTE with delivery > 0. | Backfill to FIXED for null charges |
| WhatsApp text | Unit tests for the three templates' parameters (≤ 60 characters each where the sender limits them; the URL is unchanged). | — |

Plus the R15 suites unchanged, unit tests for the send-day presets in IST (across midnight), and a browser test of the panel and the checkout copy (Frontend, the Tester).

### 15. MySQL twin

Same name, on the Hostinger line after review:
- `mode`, `quoteState` and `sendKind` are `VARCHAR` with CHECKs, as elsewhere on that line.
- The partial unique index becomes a generated column `activeOrderId = IF(state IN ('CREATING','CANCELLING','ACTIVE'), orderId, NULL)` with a unique index, as the owner-slot column does.
- The sweep's `FOR UPDATE SKIP LOCKED` works on MySQL 8.0 and MariaDB 10.6+.
- The zone read uses `LOCK IN SHARE MODE`, as in the R15 twin.
- `referenceId`, `linkId` and `idempotencyKey` are `utf8mb4_bin`.
- The copy tool copies `DeliveryZone`. It skips `DeliveryQuote` along with the other commerce tables.

## Boundaries (deltas only)

- **Always:** the server computes every amount; Razorpay data is re-fetched before money changes state; one transaction per state change with the order locked; an audit row for every admin money action.
- **Ask master first:** the Razorpay webhook event list in the dashboard; any change to `applyCapture`'s checks beyond extracting the shared core; the new WhatsApp template names.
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

## Decided (master, 11 Dec)

1. **Hold lengths:** 24 h for the shop to quote, then 24 h to pay.
2. **Open-quote limit:** 2 per customer.
3. **Stock on the send day:** the stock moves to the send day, and a shortfall is 409 STOCK_UNAVAILABLE. The admin fixes it by picking another day or adjusting stock. "In 30 minutes" is a same-day send and uses today's stock like any other order, with no bypass.
4. **"Mark as sent":** for every paid order (FIXED, QUOTE and local-slot alike): one admin action and one "on the way" message for all. §6 already says so.
5. **Payment methods:** every method enabled on the Razorpay account, the same as the main checkout. The owner can narrow them in the Razorpay dashboard later.
