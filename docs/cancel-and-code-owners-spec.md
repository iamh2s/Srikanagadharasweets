# Cancel with refund, and codes for people: V1

Owner, 29 December 2026. Two parts that ship one after the other. Part 1 is needed before live payments.

| Part | Branch | Depends on |
|---|---|---|
| 1. Cancel and refund by the shop | `codex/cancel-refund` | main `b2d26b6` |
| 2. Codes for people, with a share paid at the month end | `codex/code-owners` | part 1 (a cancelled order earns no share) |

## The owner's rules

1. A customer can't cancel a paid order. They call the shop or send a message on the website. An admin decides.
2. When the admin approves, 20% is kept and 80% goes back within 10 business days (the owner changed it from 30% on 29 December). The admin can change the amount.
3. The admin changes the status and sends the message to the customer.
4. The admin makes a code for a person. A new customer who uses it pays less, and the person gets a share of what was paid.
5. The shop pays the shares by hand at the end of the month. Every amount must be clear.
6. The policy pages say all of this.

## Part 1: cancel and refund

### One rule for the numbers: new `shared/cancelRule.ts`

`CANCEL_FEE_PERCENT = 20`, `REFUND_BUSINESS_DAYS = 10`. The admin panel and the policy pages both read them, so they can't disagree.

`suggestedRefund({ paidPaise, deliveryPaise, refundedPaise, by })`:
- the fee is `floor((paidPaise − deliveryPaise) × 20 / 10000) × 100`: from the sweets only, in whole rupees, rounded down in the customer's favour. A delivery charge in the same payment goes back in full
- no fee when the shop cancels, or when the customer says no to the delivery charge before paying it (owner, 30 December: the charge is told only after the order; the admin then chooses **Our shop cancels**)
- the refund is `max(0, paidPaise − fee − refundedPaise)`

Examples: ₹1000 gives fee ₹200 and refund ₹800. ₹475 gives fee ₹95 and refund ₹380. ₹1000 with ₹100 already sent back gives refund ₹700. ₹500 sweets with ₹70 delivery gives fee ₹100 and refund ₹470.

The owner took out the free first hour on 29 December: a customer's cancel always has the fee.

### Data: one migration

`CommerceOrder.cancelRefundPaise INT NULL`: the total that goes back as the admin approved it, part refunds from before the cancel included. CHECK: null, or `cancelledAt` is set and it is from 0 to `totalPaise`. The existing `cancelReason` values are enough: `customer_asked` (the customer asked) and `not_deliverable` (the shop cancels; its label becomes "Cancelled by the shop").

### Server

`POST /api/v1/admin/refunds` (`server/infrastructure/commerceRefunds.ts`) gets one optional field, `cancel: 'customer' | 'shop'`. Without it nothing changes: a refund of a part while the order goes on.

With `cancel`, in the same transaction as the refund row:
- lock the order row first, then the payment row, the order that captures use; every refund does this, with or without `cancel`
- refuse with 409: `NOT_PAID`, `ALREADY_CANCELLED`, and the existing `PAYMENT_UNAVAILABLE` and `REFUND_LIMIT`
- `amountPaise` may be 0; then there is no refund row and no Razorpay call
- set `cancelledAt`, `cancelReason` and `cancelRefundPaise`
- parcel not sent: put the grams back on every sweet that has an amount left; parcel sent: leave the stock alone. Accepted limit: if the amount was typed in after the order, the grams are added to it too, and the admin corrects the amount
- `recordAction('Order cancelled', orderId, 'sent back ₹500 of ₹1,000; rule ₹800')`: the rule's amount only when the admin chose another one

`cancel` together with `providerPaymentId` (an extra capture) is 400. The same cancel again (same side, same amount), whatever its `Idempotency-Key`, returns the stored answer, writes nothing and never calls Razorpay; another amount or side is 409 `ALREADY_CANCELLED`. The same key for a different request is 409 `REFUND_CHANGED`. A lost Razorpay answer works as today: the refund stays saved and "Check again" finds it.

A failed refund is still owed. The admin order shows it as `cancel.missingPaise`, and it blocks the customer's data deletion. "Try again" is a normal refund of exactly that amount, without `cancel`.

The courier charge is a payment of its own, never part of these amounts. It goes back whole when the parcel was not sent, or when it was paid after the cancel (`courierRefundDue`). The server sends it back with the cancel; for one that is still due the admin's button sends it. `deliveryRefundedAt` stores the time (docs/api-contracts.md).

The WhatsApp message "order cancelled" goes only when more than ₹0 goes back (the sweets' money, a paid delivery charge, or both), because its text names the amount.

**A cancelled paid order is no sale any more.** Every place that reads `PAID` must decide:

| Place | Change |
|---|---|
| `orderStage.ts:43`, `:108`, `:109`, `:112` | paid and cancelled is stage `cancelled`; filter and stage must agree (`server/orderStages.test.mjs`) |
| `orderStage.ts:63` | the customer sees the date of every cancel, not only their own |
| `deliveryQuoteRoutes.ts:105`, `:183` | not in the "to send" list; "Mark as sent" is refused with `ORDER_CANCELLED` |
| `deliveryQuoteService.ts:652`, `:706` | no new courier charge; an open courier link is closed after a cancel too |
| `customerErasure.ts:89` | no longer an open order; an unfinished refund still blocks |
| `postgresAdmin.ts:103`, `:111`, `:112`, `:135` | no confirmation message; the "order cancelled" message fits; courier refund reminder when the parcel was not sent |
| `whatsapp.ts:239`, `:274`, `:312`, `:352`, `:370` | the same rules in the sender |
| `postgresAdmin.ts:51` | already leaves cancelled orders out of the sales; add one figure, the money kept from cancelled orders |

Please grep `'PAID'` again when you build; this list is from `b2d26b6`.

JSON:
- customer order: `money: null | { paidPaise, refundPaise, keptPaise, refundState: 'on_its_way' | 'done' }`, set when money went back or the order is cancelled. `keptPaise` is null while the order goes on.
- admin order: `cancel` gains `refundPaise` and `keptPaise`; new `refunds: [{ id, amountPaise, state, createdAt }]`, the failed ones included.

`POST /api/v1/orders/:id/cancel` stays as it is: it only removes an unpaid order, and it already refuses a paid one.

### Admin screen: new `src/pages/AdminCancelRefund.tsx`, inside the order card like `AdminCourierCharge`

- "Customer paid ₹1,000." "Already sent back ₹0."
- three choices: **The customer asked to cancel**, **Our shop cancels**, **Only send money back, the order goes on**
- "Send back (₹)", filled in by `suggestedRefund`, can be changed; below it, live: "You keep ₹200."
- a second step with the full sentence: "Cancel order 1A2B3C4D and send ₹800 back to the customer? You can't undo this."
- a reminder: "First check that the request came from the phone number on the order."
- after it: "Cancelled on 29 December. ₹800 is on its way back. You keep ₹200." A failed refund shows "The money did not go back" and "Try again".
- **Tell the customer on WhatsApp** opens the chat with the text filled in, from the shop's own phone. This works while the automatic messages are off. When they are on, the existing "Send order cancelled" button does it.
- Enquiries: a message with an order number shows **Open this order**.

Text: "Hello Priya, your Sri Kanagadhara Sweets order 1A2B3C4D is cancelled. You paid ₹1,000. Cancellation fee ₹200. We send ₹800 back to the account or card you paid with, within 10 business days."

### Customer screen

- Paid order, not sent: "Need to cancel? Please call us or send us a message." with **Call the shop** and **Send a message**, and one line with the 20% rule. The message link opens the form on the cancellation page with the order number filled in.
- Sent order: "This order is on its way, so it can't be cancelled."
- Cancelled order: paid, fee, sent back, "within 10 business days", and later "sent".
- Unpaid order: the button says **Remove this unpaid order**. No money was paid, and it frees the sweets.

### Policy words (`shared/supportTopics.ts`, `shared/deliveryPage.ts:21`, `shared/seo.ts:50`)

The owner sees them as pictures before the release. The owner decided both open sentences on 29 December.

- **Cancel an order:** You can't cancel an order on the website yourself. Call us on {phone} or send us a message with your order number. We check each request and tell you our answer. When we approve it, we keep 20% of the amount you paid for the sweets as a cancellation fee and send the rest back. After the parcel is sent, an order can't be cancelled.
- **If we cancel your order:** We send back everything you paid, the courier charge included.
- **Courier charge:** When an order is cancelled before we send the parcel, you get the whole courier charge back.
- **When the money arrives:** Within 10 business days after we approve it, to the bank account, UPI or card you paid with.
- **Damaged, wrong or missing items:** as today, a replacement or the full amount. The fee is never kept for our own mistakes.
- **Privacy:** With your order we keep your cancel request, our decision and the refund.

Rule 4(8) of the Consumer Protection (E-Commerce) Rules, 2020 allows a cancellation fee only if the shop bears a similar charge when the shop itself cancels. This was explained to the owner, who chose on 29 December to send everything back in that case and to pay nothing extra.

## Part 2: codes for people

Simplified by the owner on 29 December: no steps, no smallest amount, no first-order rule. A person's code is a normal coupon with a share for the person, and the owner keeps the person's bank details to pay by hand.

### Shared types: `shared/codeGift.ts`

The share is counted only in the database, so there is one place for it. Only sweets count, never offer boxes.

`sharePaise = floor(max(0, sweets paid after the discount − money sent back) × share% / 100)`. With a discount of 10% and a share of 5%, sweets for ₹1000 cost the buyer ₹900; the person gets ₹45 and the shop ₹855.

### Data: two migrations

- `Coupon`: `ownerName VARCHAR(80)`, `ownerPhone VARCHAR(16)` (`+91…`, the format of an order's contact), `ownerPercent SMALLINT` 1 to 30. All null for a normal coupon, or all set. `steps` from the first migration stays unused.
- `Coupon`: `bankHolder`, `bankAccount`, `bankIfsc` (all or none) and `bankUpi`, only on a person's code; `ownerBankAt`, when they last changed; `ownerEmail`, needed for a new person, with `ownerEmailKey` and `ownerEmailVerifiedAt`
- `CouponPayout.verifiedAt`: when the person confirmed the payment
- `CommerceOrder.couponSharePercent SMALLINT NULL`: a copy at order time, 0 to 30, only with a `couponCode`. Index on `couponCode`.
- `CouponPayout`: `id`, `code` (foreign key, RESTRICT), `amountPaise > 0`, `paidAt`, `paidBy`, `voidedAt`, `voidedBy`.

### Server

**Order** (`customerOrders.ts`, where the coupon row is read):
- the order copies the percent and the share; the share is 0 when the contact or the account's phone is the code owner's own phone
- `orderAmounts()` and the payment path stay as they are

**Money** (`couponStore.ts`), always counted from the orders, never stored:
- earned: paid, delivered and not cancelled; waiting: paid, not delivered yet, not cancelled; to pay: earned minus payouts that are not voided. Delivered means confirmed with the customer's code (owner, 2 Jan 2027; before that, sent was enough)
- `GET /coupons` adds `owner: null | { name, phone, email, percent, hasBank, accountEnd, orders, sweetsPaise, earnedPaise, waitingPaise, paidPaise, toPayPaise, paidThisTaxYearPaise }`
- `GET /coupons/:code/statement?month=2026-12`: every order of that month (by the day the delivery was confirmed, India time) with number, day, sweets paid, share, state and flags (the person's own number or address), plus the payouts; an order not delivered yet is listed by the day it was paid
- an archived order still counts, so tidying the order list never changes what the shop owes
- `POST /coupons/:code/payouts { amountPaise }`: locks the coupon row, counts again, 409 `PAYOUT_CHANGED` when "to pay" is not that amount. So a double press or two admins can't pay twice.
- `DELETE /coupons/:code/payouts/:id` voids a wrong press and keeps the row
- "Has the money arrived?": the person opens one fixed page, /my-code, and signs in with Google (owner, 30 December: nothing may depend on a message that arrives). Any message only carries that address; our server sends none
- only the Gmail decides what the page shows (`GET /receipt`): every code whose address saved now is the visitor's, with its payments; no admin session counts, so no admin can confirm for them. A new address must be a Gmail, and every change of it has an audit row
- the first sign-in with that Gmail confirms the address (the page calls `POST /receipt/verify` by itself), and again after a new address; `POST /coupons/:code/payouts` answers 409 `EMAIL_NOT_VERIFIED` until then; the code works for customers from the start
- "Yes, I got the money" sets `verifiedAt` once (`POST /receipt/confirm` with the payment's id)
- a confirmed payment can't be taken back, and a payment that was taken back is not on the page
- a code with orders or payouts can't be deleted (409 `COUPON_IN_USE`), only turned off

**Store owner only**: a code with a person, a change of the person, `GET /coupons/:code/bank` and both payout writes. Every admin keeps the list (last 4 digits of the account only), normal coupons, on/off and delete. The audit log says "Bank details viewed", "changed" (old and new last 4 digits of the account) or "removed", never a full number, a name, an e-mail or a UPI ID.

**Public** `GET /api/v1/gift/:code`: `{ percentOff }` for an active code of a person. Everything else is the same 404: unknown, off, or a normal coupon. Never a name or a share. Limited per visitor.

### Browser

- `src/data/giftCode.ts`: reads `?code=`, keeps it for 30 days in this browser, takes it out of the address bar, forgets it after the order or a refusal
- `StoreWelcome.tsx`: the gift appears inside the existing welcome box, so there are never two boxes. CSS animation only; still when the visitor wants less motion.
- bag (`ShoppingOverlays.tsx`) and "Offers & Rewards" (`CustomerCommerce.tsx`): "Your gift: 5%. Add ₹200 more for 10%." The code box is filled in. A typed code gets the same line.
- `AdminCoupons.tsx`: **Add a code for a person** (name, phone, code, share; the steps under "Change the gift"), then per person: orders, earned, waiting, paid, **to pay**, **I paid ₹540**, the month's orders, **Copy link**, **Share on WhatsApp**, **Send the month's numbers on WhatsApp** (counts and sums only, never a customer's data)
- hints there: "Ask the person first: we keep the name and phone number for the payments." "The person should say that they earn money with the code." Above ₹20,000 in a tax year: "Ask your accountant about 2% TDS."
- order card: "Shop ₹855 · Ravi ₹45"
- words in Terms, Privacy and Cookies: first order of a new customer, sweets only, one code for each order; the person who shared the code gets a share and sees only numbers; the storage item

## Checks

Part 1:
- `shared/cancelRule`: the four examples, 0 and 1 paise, shop cancels with and without a delivery charge
- `server/orders.postgres.test.mjs` and `server/productionAdmin.postgres.test.mjs`: cancel with 80%, with a changed amount, with 0; twice with the same key; two admins at once; cancel against "Mark as sent" at the same time; more than was paid; an unpaid order; stock back or not; courier link closed; Razorpay answer lost, then found; sales figures; stage filter
- courier charge: refused when the order already paid for delivery; paid after the cancel; "Refunded in Razorpay" pressed twice
- WhatsApp: no confirmation after a cancel, the cancelled message goes with the amount sent back
- browser at 320 and 1280: admin panel, customer's order page, message form with the number filled in, keyboard, focus after each step

Part 2:
- a small order, a second order, code off, a normal coupon as before, the person's own order
- bank details: complete account or UPI ID, kept, changed and removed; refused for other admins; never in the list, the audit log or the statement
- share only after "sent"; smaller after a part refund; gone after a cancel, also after the payout (then "to pay" is below zero and comes off the next payment)
- two admins press "I paid" at once; void; delete refused; share changed later
- the public address never shows a name, a share or a normal coupon
- both write lists in `server/formsHardening.test.mjs`

## Out of scope

- Automatic payment to the code owner's bank (Razorpay Route needs a yearly turnover above ₹40 lakh and a person who serves the customers)
- Cancelling one sweet of an order: the admin sends a part back and writes a note
- A login for code owners, an own link for every customer, a luck wheel
- A new text of the approved WhatsApp message "order cancelled": today's text fits, it names the amount sent back
