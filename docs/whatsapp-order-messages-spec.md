# Spec: WhatsApp order confirmation — V1

Status: decided by master on 7 Dec 2026, under the owner's standing delegation. The owner asked at about 22:20 IST: "i need to send the order success message on whatsapp". The owner can override any default below.

## Objective

When an order is paid, the customer automatically gets one WhatsApp message from Sri Kanagadhara Sweets. It confirms the order reference, the amount, and the dispatch date and slot. It goes only to customers who ticked the WhatsApp box at checkout.

Success means:
- the message arrives within about a minute of payment;
- at most one message per order (a rare duplicate is accepted only after a crash mid-send);
- nobody who didn't opt in gets a message;
- checkout and payment never wait for WhatsApp, and never fail because of it.

## Decisions (master's defaults)

1. **Provider: Meta WhatsApp Cloud API, called directly.** This means `POST https://graph.facebook.com/<version>/<PHONE_NUMBER_ID>/messages`, with no middleman (BSP) fees. Pin the Graph API version in one constant. Use the built-in `fetch`; no new dependency.
2. **Trigger: only when an order becomes PAID.** Today `applyCapture` in `server/infrastructure/commercePayments.ts` is the only place that sets PAID. The webhook, the checkout-return verify and the reconcile all go through it. PAYMENT_REVIEW, expired and unpaid orders get nothing.
3. **Recipient:** the order's `address.contact`, already validated as `^\+91[6-9]\d{9}$`.
4. **Consent:** a checkout tick box, unticked by default, shown only while the feature is on.
   - WhatsApp's Business Messaging Policy requires the customer's opt-in.
   - India's DPDP Act needs a clear, affirmative yes, so a pre-ticked box is not allowed.
5. **Message:** one approved Utility template in English. The name comes from env, default `order_confirmed`; the language default is `en`.
6. **Off by default:** it ships switched off in a normal release and is turned on after the owner's Meta setup.
7. **V1 is only the order confirmation.**

## Template

The owner submits this in WhatsApp Manager. The text must match the code's parameter order.

- Name: `order_confirmed`
- Category: Utility
- Language: English
- Body:

  > Hello {{1}}, thank you for ordering from Sri Kanagadhara Sweets. Your order {{2}} is confirmed and paid: ₹{{3}}. We will dispatch it on {{4}} ({{5}}). For help, call us on +91 76039 45699.

| Param | Value |
|---|---|
| {{1}} | First word of `address.recipient`, sanitised, at most 30 characters. If empty, "there". |
| {{2}} | The order reference the customer already sees on the order and track-order pages. |
| {{3}} | `totalPaise` in rupees, formatted en-IN, for example `1,249` or `1,249.50`. |
| {{4}} | `dispatchDate`, for example `12 Dec 2026`. It is a DATE column, so format it in UTC to avoid a day shift. |
| {{5}} | The label of the delivery slot the customer picked. |

Sanitise every parameter:
- Meta refuses newlines, tabs and more than 4 spaces in a row.
- Strip control characters (`\p{Cc}`, U+2028, U+2029), collapse whitespace, trim, and cap the length.

## Data

All changes are additive migrations. The MySQL version goes as a separate commit on `codex/mysql-foundation`, including the copy tool.

**`CommerceOrder.whatsappOptIn`:** `BOOLEAN NOT NULL DEFAULT false`. Old orders get false.

**New table `CommerceNotification`:**

| Column | Type and rule |
|---|---|
| `id` | uuid primary key |
| `orderId` | uuid, foreign key to `CommerceOrder`, ON DELETE RESTRICT |
| `channel` | `'WHATSAPP'` |
| `recipient` | varchar(16), E.164 |
| `state` | QUEUED, SENDING, SENT or FAILED |
| `attempts` | int, default 0 |
| `nextAttemptAt` | timestamptz |
| `leaseUntil` | timestamptz, nullable |
| `providerMessageId` | varchar(128), nullable |
| `lastError` | varchar(64), nullable; a code only, never provider free text |
| `createdAt` | timestamptz |
| `sentAt` | timestamptz, nullable |

- `UNIQUE(orderId, channel)`, so there is at most one message per order.
- `INDEX(state, nextAttemptAt)`.

**Queueing:** inside `applyCapture`'s transaction, in the same branch that sets PAID:
- If the order is opted in and the feature is on, insert one QUEUED row due now. Use ON CONFLICT DO NOTHING.
- It commits with the payment, so it is never lost and never doubled.
- Nothing is queued while the feature is off.

## Sending

`sendDueWhatsApp()` does these steps:
1. **Claim:** take up to 10 due rows with a lease on the database clock: `QUEUED` with `nextAttemptAt <= now()`, or `SENDING` with `leaseUntil < now()`. Use FOR UPDATE SKIP LOCKED. Set `SENDING`, `leaseUntil = now() + 60 s`, and `attempts + 1`.
2. **Send:** build the parameters from a fresh read of the order, then POST with a 10 s timeout.
3. **Success:** a 2xx with `messages[0].id` sets SENT, with `providerMessageId` and `sentAt`.
4. **Temporary failure:** network errors, timeouts, 429, 5xx and Meta throttling codes put the row back to QUEUED with backoff (about 1, 2, 5, 15, 30 and 60 min). After 8 attempts or 24 h it becomes FAILED.
5. **Permanent failure:** for example, the number is not on WhatsApp, a template or parameter error, or another 4xx. The row becomes FAILED with the code, with no retry storm.
6. **Auth or config failure:** an invalid token or permission keeps the rows QUEUED with long backoff and logs one warning code. Fixing the token then sends them.

This is at-least-once delivery: if the process dies after Meta accepts but before SENT is saved, the row is retried. Accepted, because the Graph API has no idempotency key. SENT means Meta accepted the message. Delivered and read receipts are V2.

**Where it runs:**
- Render, now: an in-process interval every 30 s while the feature is on. It stops on shutdown.
- Hostinger, later: the same function from the 1-minute cron. The lease makes overlapping runs safe.

## Configuration (server env only)

| Variable | Rule |
|---|---|
| `WHATSAPP_ORDER_MESSAGES` | `1` turns the feature on; anything else means off |
| `WHATSAPP_PHONE_NUMBER_ID` | digits only |
| `WHATSAPP_TEMPLATE_NAME` | default `order_confirmed` |
| `WHATSAPP_TEMPLATE_LANGUAGE` | default `en` |
| `WHATSAPP_ACCESS_TOKEN` | secret; the owner pastes it into the hosting panel |

- The token never goes in chat, git, logs, API responses or the browser.
- If `WHATSAPP_ORDER_MESSAGES=1` but a value is missing or malformed, log one `WHATSAPP_CONFIG_INVALID` warning and stay off. Never fail the API start for this.
- Add `whatsappOrderMessages: boolean` to a public response the checkout already reads (Backend picks which one). It is true only when the feature is fully configured.

## API (docs/api-contracts.md)

- **Order create body:** a new optional boolean `whatsappOptIn` in the strict schema, default false.
  - It is stored as false while the feature is off, even if a client sends true.
  - Include it in the idempotency intent hash.
- **Admin order list and detail:** `whatsapp: { state, lastError } | null`, where null means not opted in.

## Frontend

- **Checkout,** where `address.contact` is entered:
  - a native checkbox, unticked;
  - label: "Send my order confirmation to this number on WhatsApp";
  - hint: "Only messages about this order, from Sri Kanagadhara Sweets.";
  - shown only when `whatsappOrderMessages` is true; its value is sent as `whatsappOptIn`.
- **Order success page:** if the customer opted in, one line: "We'll send your confirmation on WhatsApp."
- **Admin orders:** "WhatsApp: sent", "waiting", "failed (reason)" or "not chosen".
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

Tests never call Meta. Production always uses `https://graph.facebook.com`. Tests inject the sender's fetch, or use a local stub URL that is honoured only outside production.

PostgreSQL tests:
1. A paid, opted-in order queues exactly one row in the same transaction. A forced rollback leaves no row.
2. Not opted in, feature off, PAYMENT_REVIEW, or unpaid: no row.
3. Capture, webhook and reconcile racing still give one row.
4. The sender:
   - success sets SENT with the id;
   - 429, 5xx or a timeout re-queues with backoff;
   - a permanent 400 sets FAILED with the code;
   - an expired lease is claimed again;
   - two senders in parallel never send the same row.
5. Sanitising: a newline, a tab or a very long name.
6. Logs and error responses never contain the phone number or the token. Assert on captured logs.

Frontend tests: the box is hidden when off, unticked by default, and sends `whatsappOptIn`; it has an accessible name; the admin status labels are right.

Mutation checks: queueing outside the transaction, and claiming without the lease, must make tests fail.

## Boundaries

- **Always:**
  - additive migrations, and the MySQL commit;
  - redact phone numbers and tokens;
  - keep the feature off unless fully configured;
  - WhatsApp errors never change checkout or payment results.
- **Ask master first:** any payment-flow change beyond the one queue insert; any new dependency.
- **Never:**
  - real Meta calls or real phone numbers in tests;
  - the token anywhere but the server env;
  - messages without opt-in;
  - marketing messages.

## Success criteria

1. With the feature on and a stub Graph API, a paid order with the box ticked makes exactly one POST to `/<PHONE_NUMBER_ID>/messages`, using template `order_confirmed`/`en` and the 5 parameters in order, within 60 s. The admin shows "sent".
2. Not ticked, feature off, payment review, expired or unpaid: zero POSTs.
3. If the stub returns 500 twice and then 200, the result is one SENT row. Checkout and payment responses are unchanged.
4. A permanent error sets FAILED with its code, with no repeated retries.
5. No phone number or token appears in logs, error responses, the browser bundle or git. Gitleaks is clean.
6. Feature off: the box is hidden, and the API stores false even if true is sent.
7. All CI checks pass, including checkout:browser 1–3.

## Out of scope (V2)

- Meta status webhooks (delivered or read) and an admin "Resend" button.
- Dispatch, delivery, refund, offer or marketing messages.
- A Tamil template, and a "Track order" button, which needs the final domain.
- A manual wa.me "Send on WhatsApp" admin link.
- Remembering the customer's choice in their profile.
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
