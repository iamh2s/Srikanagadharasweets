# Spec: WhatsApp order confirmation — V1

Status: decided by master on 7 Dec 2026, under the owner's standing delegation. The owner asked at about 22:20 IST: "i need to send the order success message on whatsapp".

Revision 2: changed after the auditor's spec read (M1, M2, M3, L1–L3 and nits).

Revision 3 (8 Dec 2026), done before the feature is switched on: follows the code review of 9132945 (WA-1 to WA-3) and the Tester's admin-label note. The name allowlist has no dot. It skips initials, titles and parts made only of punctuation, so Tamil-style names like "S. Ramesh" still give "Ramesh". Admin null means only "not opted in". The privacy line also names the first name.

Revision 4 (8 Dec 2026), also before switch-on: follows the review of 66dfa93 (WA-4 and the auditor's admin note) and the Tester's Tamil-title note. The admin shows "waiting" only while a message can still come. The name split also breaks on the Hangul filler letters. The Tamil-script titles திரு and திருமதி are skipped.

The owner can override any default below.

## Objective

When an order is paid, the buyer automatically gets one WhatsApp message from Sri Kanagadhara Sweets. It confirms the order reference, the amount, and the delivery date and slot. It goes only to buyers who confirmed at checkout that the contact number is their own WhatsApp number.

Success means:
- the message arrives within about a minute of payment;
- at most one message per order (a rare duplicate is accepted only after a crash mid-send);
- nobody who didn't opt in gets a message, and gift recipients never do;
- the payment path is not changed at all.

## Decisions (master's defaults)

1. **Provider: Meta WhatsApp Cloud API, called directly.** This means `POST https://graph.facebook.com/<version>/<PHONE_NUMBER_ID>/messages`, with no middleman (BSP) fees. Pin the Graph API version and host in one constant. Use the built-in `fetch`; no new dependency.
2. **Trigger: the order is PAID. The payment code is untouched.**
   - `applyCapture` in `server/infrastructure/commercePayments.ts` is the only place that sets PAID.
   - The sender finds paid, opted-in orders from data that is already stored: `paymentState`, `paidAt` and the opt-in columns.
   - No WhatsApp code runs inside the payment transaction.
3. **Recipient:** the order's `address.contact` (`^\+91[6-9]\d{9}$`), read at send time.
4. **Consent:**
   - The checkout tick box says: "This is my WhatsApp number. Send my order confirmation here."
   - It is unticked by default, shown only while the feature is on, and hidden when the order is a gift.
   - The server stores no opt-in when the feature is off, or when `address.giftMessage` is present.
   - The server records when the customer consented and which label version they saw. DPDP s.6(10) puts the burden of proving consent on the shop.
5. **Message:** one approved Utility template in English. The name comes from env, default `order_confirmed`; the language default is `en`.
6. **Off by default:** it ships switched off in a normal release and is turned on after the owner's Meta setup, and only after the privacy page names WhatsApp (Meta).
7. **V1 is only the order confirmation.**

## Template

The owner submits this in WhatsApp Manager. The text must match the code's parameter order.

- Name: `order_confirmed`
- Category: Utility
- Language: English
- Body:

  > Hello {{1}}, thank you for ordering from Sri Kanagadhara Sweets. Your order {{2}} is confirmed and paid: ₹{{3}}. We will deliver it on {{4}}, {{5}}. For help, call us on +91 76039 45699.

| Param | Value |
|---|---|
| {{1}} | The buyer's first name, from `Customer.name`. Strip `\p{Cf}` (including bidi controls), split the name on spaces, dots and the Hangul filler letters (U+115F, U+1160, U+3164, U+FFA0, which many apps draw as blanks), then use the first part that matches `^(?=.*\p{L})[\p{L}\p{M}'-]{2,30}$` (at least one letter) and is not a title. The titles, ignoring case, are Dr, Mr, Mrs, Ms, Miss, Prof, Smt, Shri, Sri and Thiru, plus the Tamil-script titles திரு and திருமதி. Selvi is not on the list, because it is a common given name here. This skips initials and titles: "S. Ramesh", "S Ramesh" and "K.S. Ramesh" give "Ramesh", "Dr. Priya Devi" gives "Priya", and "-- Ramesh" gives "Ramesh". If no part matches, use "there". A dot can never appear, so a name like "evil.com" never shows as a link. This is the only parameter the customer controls. |
| {{2}} | The full order id (UUID), the reference the success page, account orders and admin already show. A short order number shown everywhere is V2. |
| {{3}} | `totalPaise` in rupees, formatted en-IN, for example `1,249` or `1,249.50`. |
| {{4}} | `dispatchDate` formatted like the checkout's "Delivery slot on" label: en-IN, dateStyle long, in UTC (for example `12 December 2026`). |
| {{5}} | The slot exactly as the checkout shows it, for example `09:00–12:00 IST`. |

All parameters: no newlines, tabs or more than 4 spaces in a row; strip control characters; trim; cap the length.

## Data

All changes are additive migrations. The MySQL version goes as a separate commit on `codex/mysql-foundation`.

**`CommerceOrder` gets two columns:**
- `whatsappOptInAt TIMESTAMPTZ NULL`: when the buyer opted in. Null means no opt-in.
- `whatsappOptInLabel VARCHAR(16) NULL`: the label version they saw, for example `wa-v1`, kept as a constant next to the label.

The API's `whatsappOptIn` boolean is derived from `whatsappOptInAt IS NOT NULL`.

**New table `CommerceNotification`:**

| Column | Type and rule |
|---|---|
| `id` | uuid primary key |
| `orderId` | uuid, foreign key to `CommerceOrder`, ON DELETE CASCADE, so it can't block a future order erasure |
| `channel` | `'WHATSAPP'` |
| `state` | QUEUED, SENDING, SENT or FAILED |
| `attempts` | int, default 0 |
| `nextAttemptAt` | timestamptz |
| `leaseUntil` | timestamptz, nullable |
| `claimToken` | uuid, nullable |
| `providerMessageId` | varchar(128), nullable |
| `lastError` | varchar(32), nullable; a code from the fixed list |
| `createdAt` | timestamptz |
| `sentAt` | timestamptz, nullable |

- `UNIQUE(orderId, channel)` and `INDEX(state, nextAttemptAt)`.
- There is no copy of the phone number: it is read from the order at send time.

## Sending

Each run of `runWhatsAppSender()` does the following, and only while the feature is on:

1. **Enqueue.** Insert one QUEUED row for every order that is PAID, opted in and paid within the last 24 hours, and has no WhatsApp row yet:
   `INSERT … SELECT … FROM CommerceOrder WHERE paymentState='PAID' AND whatsappOptInAt IS NOT NULL AND paidAt > now() - interval '24 hours' AND NOT EXISTS (…)`, then `ON CONFLICT (orderId, channel) DO NOTHING`.
   - On MySQL, use a no-op `ON DUPLICATE KEY UPDATE`, never `INSERT IGNORE`, which hides other errors.
   - Orders made while the feature was off store no opt-in, so turning it on sends nothing old.
2. **Claim one row at a time,** up to 10 per run. Use the database clock and FOR UPDATE SKIP LOCKED:
   - due rows are QUEUED with `nextAttemptAt <= now()`, or SENDING with `leaseUntil < now()`;
   - set SENDING, `leaseUntil = now() + 2 min`, a new `claimToken`, and `attempts + 1`.
3. **Re-check.** Re-read the order. If it is not PAID any more, has no opt-in, or was paid more than 24 h ago, set FAILED with `NOT_ELIGIBLE` or `GAVE_UP` and don't send.
4. **Send.** POST the template with a 10 s timeout.
5. **Fence every result write.** Use `UPDATE … WHERE id = ? AND claimToken = ?`, so a late worker can't overwrite a newer claim.
   - **Success:** a 2xx with `messages[0].id` sets SENT, with `providerMessageId` and `sentAt`.
   - **Temporary failure:** network errors, timeouts, 429, 5xx and Meta throttling put the row back to QUEUED with backoff (about 1, 2, 5, 15, 30 and 60 min).
   - **Permanent failure:** the number is not on WhatsApp, an invalid number, a template or parameter error, or another 4xx. The row becomes FAILED with the code, with no retry.
   - **Auth or config failure:** an invalid token or permission puts the row back to QUEUED with a 30 min backoff, and logs one warning code per run. These attempts don't count toward the cap: the fenced result write undoes the claim's `attempts + 1`, so an auth error leaves `attempts` unchanged.
   - **Cap:** after 8 counted attempts, or 24 h after `paidAt` for every row, the row becomes FAILED with `GAVE_UP` (or the last code).
6. **lastError codes, a fixed list:** NOT_WHATSAPP_USER, INVALID_NUMBER, TEMPLATE_ERROR, RATE_LIMITED, PROVIDER_ERROR, AUTH_ERROR, TIMEOUT, NOT_ELIGIBLE, GAVE_UP.

This is at-least-once delivery: if the process dies after Meta accepts but before SENT is saved, the row is retried after the lease ends. Accepted, because the Graph API has no idempotency key.

**Where it runs:**
- Render, now: in process, and non-reentrant. The next run is scheduled 30 s after the current one finishes, never on a fixed interval. It stops on shutdown.
- Hostinger, later: the same function from the 1-minute cron. The claim token and lease make overlapping runs safe.

**Cutover:** only one environment may have the feature on at a time. The copy tool doesn't copy QUEUED or SENDING rows (or the feature is off during cutover). On MySQL, SKIP LOCKED needs MySQL 8.0.1+ or MariaDB 10.6+.

## Configuration (server env only)

| Variable | Rule |
|---|---|
| `WHATSAPP_ORDER_MESSAGES` | `1` turns the feature on; anything else means off |
| `WHATSAPP_PHONE_NUMBER_ID` | digits only |
| `WHATSAPP_TEMPLATE_NAME` | default `order_confirmed`; must match `^[a-z0-9_]+$` |
| `WHATSAPP_TEMPLATE_LANGUAGE` | default `en`; must match `^[a-z]{2}(_[A-Z]{2})?$` |
| `WHATSAPP_ACCESS_TOKEN` | secret; the owner pastes it into the hosting panel |

- The token never goes in chat, git, logs, API responses or the browser.
- If `WHATSAPP_ORDER_MESSAGES=1` but a value is missing or malformed, log one `WHATSAPP_CONFIG_INVALID` warning and stay off. Never fail the API start for this.
- The public flag `whatsappOrderMessages` sits in `GET /api/v1/auth/checkout-profile` data. That response is no-store, never a CDN-cached list. It is true only when fully configured.

## API (docs/api-contracts.md)

- **Order create:** `whatsappOptIn` (optional boolean, default false) at the top level, in the strict schema and the idempotency intent.
  - True stores `whatsappOptInAt = now()` and the label version.
  - It is ignored, so nothing is stored, when the feature is off or `address.giftMessage` is present.
- **`GET /api/v1/payments/attempts/:orderId/status`:** adds `whatsappOptIn` (the stored value), for the success-page line.
- **Admin order list and detail:** `whatsapp: { state, lastError } | null`, where null means not opted in. An opted-in order with no row reads `{ state: 'QUEUED', lastError: null }` ("waiting") only while a message can still come: unpaid and not expired, in payment review, or paid within the last 24 h. Otherwise it reads `{ state: 'FAILED', lastError: 'NOT_ELIGIBLE' }` for an unpaid order that expired, or `{ state: 'FAILED', lastError: 'GAVE_UP' }` for an order paid more than 24 h ago.

## Frontend

- **Checkout,** where `address.contact` is entered:
  - a native checkbox, unticked;
  - label: "This is my WhatsApp number. Send my order confirmation here.";
  - hint: "Only messages about this order, from Sri Kanagadhara Sweets.";
  - shown only when `whatsappOrderMessages` is true and the order is not a gift. Ticking "This is a gift" hides the box and sends false.
- **Order success page:** if the stored `whatsappOptIn` is true, one line: "We'll send your confirmation on WhatsApp."
- **Admin orders:** "WhatsApp: sent", "waiting", "failed (CODE)" or "not chosen".
- **Privacy page:** a line naming WhatsApp (Meta Platforms) as the service that receives the phone number, first name and order details for customers who choose WhatsApp order messages.
- Keyboard and screen-reader friendly, and works at 320 px.

## Commands

The repo's own commands:
- `tsc -b --force`
- `npm test`
- `npm run test:api`
- `npm run test:orders:postgres` and `node --test server/productionAdmin.postgres.test.mjs`, with `SKS_ORDER_TEST_DATABASE_URL` set to your own disposable postgres:17-alpine
- `npm run build`
- `npm run test:seo`
- the release smoke
- `npm run test:checkout:browser`, set up as CI does

## Testing

Tests never call Meta. Production always uses `https://graph.facebook.com`. Tests inject the sender's fetch, or use a stub URL that is honoured only outside production.

PostgreSQL tests:
1. **Enqueue.** A paid, opted-in order paid within 24 h gets exactly one row. Each of these gets no row:
   - not opted in;
   - a gift (giftMessage present);
   - the feature off at order time;
   - PAYMENT_REVIEW, UNPAID or expired;
   - paid more than 24 h ago.
   Running enqueue twice still gives one row.
2. **The payment path is unchanged.** applyCapture's results and responses are byte-identical to before; its diff is empty.
3. **The sender:**
   - success sets SENT;
   - 429, 5xx or a timeout re-queues with backoff;
   - a permanent 400 sets FAILED with its code;
   - an auth error stays QUEUED without using an attempt;
   - the 24 h cap sets GAVE_UP;
   - an order that is no longer eligible gets NOT_ELIGIBLE;
   - an expired lease is claimed again;
   - a late worker's result write is refused by the claim-token fence;
   - two senders in parallel never send the same row;
   - the loop never overlaps itself.
4. **The name parameter:** allowlisted, with bidi controls, a URL-like name or an empty name falling back to "there".
5. **Redaction:** logs and error responses never contain the phone number or the token. Assert on captured logs.

Frontend tests:
- the box is hidden when off and hidden for gifts;
- it is unticked by default and sends `whatsappOptIn`;
- it has an accessible name and hint;
- the admin labels are right;
- the privacy line is present.

Mutation checks: dropping the claim-token fence, dropping the 24 h filter, or dropping the gift rule must make tests fail.

## Boundaries

- **Always:**
  - additive migrations, and the MySQL commit;
  - redact phone numbers and tokens;
  - keep the feature off unless fully configured;
  - no WhatsApp code in the payment transaction.
- **Ask master first:** any change to the payment path; any new dependency.
- **Never:**
  - real Meta calls or real phone numbers in tests;
  - the token anywhere but the server env;
  - messages without opt-in, or to gift recipients;
  - marketing messages.

## Success criteria

1. With the feature on and a stub Graph API, a paid order with the box ticked (not a gift) makes exactly one POST to `/<PHONE_NUMBER_ID>/messages`, using template `order_confirmed`/`en` and the 5 parameters in order, within 60 s. The admin shows "sent".
2. Not ticked, a gift, feature off at order time, payment review, unpaid, expired, or paid more than 24 h ago: zero POSTs.
3. If the stub returns 500 twice and then 200, the result is one SENT row. Payment responses are unchanged, because the payment code is unchanged.
4. A permanent error sets FAILED with its code, with no repeated retries.
5. No phone number or token appears in logs, error responses, the browser bundle or git. Gitleaks is clean.
6. Feature off: the box is hidden, and the API stores no opt-in even if true is sent.
7. All CI checks pass, including checkout:browser 1–3.

## Out of scope (V2)

- Meta status webhooks (delivered or read), which must verify X-Hub-Signature-256, and an admin "Resend" button.
- Dispatch, delivery, refund, offer or marketing messages.
- A Tamil template, and a "Track order" button, which needs the final domain.
- A short, readable order number shown on the success page, account, admin and WhatsApp alike.
- A manual wa.me "Send on WhatsApp" admin link.
- Remembering the customer's choice in their profile.
- An explicit server-side gift flag. Today the client hides the box for gifts and the server refuses an opt-in when there is a gift message.
- One-time-code (OTP) verification of the WhatsApp number. Accepted risk in V1: a modified client could opt in someone else's number on a non-gift order. The cost of a paid order is the only barrier; the buyer's own name in {{1}} and the "This is my number" label keep the harm small.
- Hostinger guide lines (env vars and the cron entry): DevOps adds them at the move.

## Owner setup (only the owner can do these)

1. Create a Meta Business account at business.facebook.com with the company email.
2. In WhatsApp Manager, set up the account and the sending number:
   - create a WhatsApp Business Account with the display name "Sri Kanagadhara Sweets";
   - add the sending phone number. A new SIM is simplest; Meta may offer to connect the shop's current WhatsApp Business app number.
3. Add a payment method in Meta for message charges. Expect roughly ₹0.11–0.15 per order message in India; check Meta's rate card.
4. Create the template above exactly and wait for approval.
5. Create a permanent System User token with `whatsapp_business_messaging`. Paste it into the hosting panel as `WHATSAPP_ACCESS_TOKEN` only when master says. Never send it in chat.
6. Send master the Phone Number ID. It is not secret.

Optional: Meta business verification, which raises the starting limit of 250 customers a day.
