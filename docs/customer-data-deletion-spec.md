# Spec: Delete a customer's data (admin tool) — V1

Status: revision 2.1, for the auditor's review of the 2.0 → 2.1 delta before any code. Drafted by DevOps on 12 Dec 2026 from `main` 1a4f3da (R15.2); revised 14 Dec 2026.
Backend builds it, after R16 (it depends on R16's order states). Database work stays with Backend's migration owner.

## 1. Objective

The privacy page will promise that a customer can ask us to delete their data and that we do it within 30 days
(`/privacy#delete-your-data`). Meta asks for this before it approves WhatsApp, and the DPDP Act 2023 expects it. Today no
route can do it: admins can only archive orders and enquiries. The owner can't run SQL, and agents never touch the
production database. So the promise needs a real tool first.

User: a Super Admin (the owner, or a Super Admin they appointed) who received a deletion request by email, phone or WhatsApp.

Success: from the admin page, the Super Admin looks up the person by email or phone and sees exactly what will be erased
and what will be kept. They type a confirmation and get a done answer. Afterwards:
- no table, Redis key or Firebase account holds that person's name, email, phone or address;
- the records the law makes us keep (orders, payments, refunds) remain, without contact details;
- an audit row shows who did it and when, with no personal data.

## 2. Assumptions

1. It is built after R16 is merged: it uses `quoteState`, `dispatchedAt` and `DeliveryQuote` from `docs/delivery-quotes-spec.md`.
2. The shop is the data fiduciary. Razorpay and Meta keep their own copies under their own legal duties, and we can't
   erase those (§3.4). The privacy page must say so; Frontend owns that wording.
3. Orders, payments and refunds are kept for **8 years** from the end of the financial year (CGST Act s.36 with Rule 56,
   72 months from the annual return due date, rounded up), with contact details removed. The owner's accountant confirms
   this (§11, open items).
4. One request erases one person, found by one identifier: an email or a 10-digit Indian mobile number.

## 3. Data map

"Erase" means delete or set to null. "Pseudonymize" means the row stays, with every field that identifies the person
replaced. "Keep" means unchanged.

### 3.1 Postgres

| Table / field | Holds | Action |
|---|---|---|
| `Customer` | `name`, `email`, `phone`, `checkoutDetails` (name, email, contact, street, city, state, PIN) | **Pseudonymize**. Orders reference it with `onDelete: Restrict`, so the row stays: set `name`, `email`, `phone` and `checkoutDetails` to null, `status` to DISABLED, `firebaseUid` to `erased:<Customer.id>`, and a new `erasedAt` to now. The `id` (a random UUID) stays as the pseudonymous customer ref. |
| `CustomerAddress` | Recipient, street, city, state, PIN | **Erase** (delete every row of the customer). |
| `CommerceOrder.deliveryAddress` (JSON) | Recipient, contact, email, street, city, state, PIN | **Pseudonymize**: replace with `{"erased":true,"state":<state>,"pincode":<PIN>}` (`pincode` is the key the existing readers use). State is the place of supply on a GST invoice. The PIN ties the order to its delivery zone and charge. Neither identifies a person alone. **Exception:** an order of ₹50,000 or more also keeps `invoice` until the retention ends (CGST Rule 46, unregistered buyer): the buyer's name and address plus the delivery address when the buyer is erased, only the delivery address when a gift receiver is erased (§5 step 5). Phone and email are erased now. |
| `CommerceOrder.adminNote` | Free text an admin typed; may name the person | **Erase** (null). |
| `CommerceOrder.trackingNumber` | A courier reference that, on the courier's site, can lead to the delivery address | **Erase** (null). `courierName` and `dispatchedAt` stay. |
| `CommerceOrder` money, dates, lines, zone, `paymentState`, `paidAt`, `whatsappOptInAt` and label, `dispatchedAt`, `courierName` | Accounting, plus the consent record | **Keep**. The opt-in time and label are kept as proof of the consent the person gave, now pseudonymous. |
| `CommerceOrderLine` | Products, prices | **Keep**. |
| `CommercePayment`, `CommercePaymentEvent`, `CommerceRefund` | Provider ids, amounts, states, payload hashes; `requestedBy` is an admin uid | **Keep**. No customer contact data is stored here. |
| `DeliveryQuote` (R16) | Amounts, link id, `shortUrl`, times, `createdBy` (admin) | **Keep**, except `shortUrl`, which is set to null on every scrubbed order: the Razorpay page behind it shows the buyer's details. The link id stays for reconciliation. |
| `CommerceNotification` | No phone (read from the order at send time), states, error codes | **Keep** sent and failed rows. **Cancel** unsent ones (§5 step 6). |
| `CommerceOrder.deliveryAddress` of **another buyer's gift order** whose delivery contact, receiver's phone or email matches (§4) | The receiver's name, contact, address | **Pseudonymize** the ticked orders the same way (§5). The buyer's account and their other orders are untouched. |
| `CustomerEnquiry` | Name, email, phone, subject, message, location | **Erase** (delete) the ticked rows whose `email` or `phone` matches (§4), whether `contact` or `admin` source, archived or not. Enquiries are not accounting records. |
| `Coupon.ownerName`, `ownerPhone`, `ownerEmail`, `bankHolder`, `bankAccount`, `bankIfsc`, `bankUpi` | Name, phone, e-mail and bank details of a code's person | Not searched by this tool: they belong to the person with the code, not to a customer. The store owner changes the name and phone by hand in the code, and removes the e-mail and bank details there. |
| `AdminAuditEvent` | Admin uids, actions, refs; no customer contact data today | **Keep**. The new rows hold no personal data (§6). |
| `Administrator`, `AdminInvitation`, `AdminPasskey` | Admin accounts | **Never touched**. A request that matches one is refused (§7). |

### 3.2 Redis

| Key | Holds | Action |
|---|---|---|
| `sks:auth:owner:<sha256(uid)>` (customer scope) | The live session's digest | **Erase**, after reading the digest. |
| `sks:auth:session:<digest>` | The session: uid, role, expiry, and the Google photo URL (`identity.ts:216-217`) | **Erase**. |
| `sks:erasure:ledger` (new; a set with **no expiry**) | Ids only: `customer:<uuid>`, `enquiry:<uuid>`, `order:<uuid>` for every erased row. No names, emails or phones. | **Write**, after the commit (§5 step 8). It lets an erasure survive a database restore (§9). A move of Redis (Upstash, Hostinger) must copy this key. |
| `sks:wa-known:<hash of the owner>` | The WhatsApp numbers a customer or a visitor's device proved, as hashes that include the owner, 180 days from the right code | **Erase** the customer's by uid, and a device's through an erased enquiry (next row). A failure keeps the follow-up pending. |
| `sks:wa-known-enquiry:<enquiry id>` | Which device key sent the enquiry, 180 days | **Erase**, after reading it. A device is remembered only when its enquiry is accepted, so every device has one. |
| `sks:csrf:*`, `sks:rate:api:*`, `sks:rate:inquiries:*`, `sks:auth:rate:*` | Tokens and counters keyed by session hash or IP, expiring within 15 minutes | **Leave to expire**. They hold no name, email or phone and can't be found by them. |

Guest carts: `server/guestCart.ts` (`test_guest_carts`) exists only in the test build. The live saved bag is in the
customer's own browser. Nothing to do on the server; the privacy text tells people to clear site data.

### 3.3 Firebase Auth

The customer's Firebase user (Google or phone sign-in) holds their email, phone, name and photo URL. **Erase**:
`revokeRefreshTokens(uid)`, then `deleteUser(uid)` after the database commit (§5 step 8). `auth/user-not-found` counts as done.

### 3.4 Outside our systems (stated on the privacy page, not erased)

- **Razorpay:** payment records, and R16's Payment Links, which carry the buyer's name, phone and email
  (`deliveryQuoteService.ts:67-75`). Razorpay keeps them under RBI and PMLA rules.
- **Meta (WhatsApp):** messages already sent.
- **Analytics:** when GA4 or Clarity is switched on at launch, the privacy section names them too. This tool can't
  erase their data.
- **Email:** messages the shop exchanged with the person. The owner deletes those by hand if asked.
- **Logs:** request logs hold route templates and codes only, with no IPs or bodies (`requestLog.ts`). The new routes must
  never log the identifier or the match list. Render keeps its logs for a short platform-set time.
- **Database backups:** the provider's backups keep old rows until they expire. The privacy page states the backup
  retention time (§11, Decided 3).

## 4. Matching

- The input is one identifier. Anything else is 400 INVALID_INPUT.
  - **Email:** trimmed and lower-cased. Only for `gmail.com` and `googlemail.com` are dots and a `+tag` in the local
    part removed and `googlemail.com` read as `gmail.com` (`canonicalGmail`, extended for `googlemail.com`). Every other
    domain is lower-cased only, because dots and `+` can be different mailboxes there.
  - **Phone:** reduced to its 10 digits after an optional `+91` or `0`; it must match `^[6-9]\d{9}$`.
  - **Both sides are normalized:** stored values go through the same function before comparing, never the input alone.
- **Customers** match on `Customer.email`, `Customer.phone` (stored as `+91…`), `checkoutDetails.email` or
  `checkoutDetails.contact`.
- **Enquiries** match on `CustomerEnquiry.email` or `phone`.
- **Gift receivers:** orders of other customers whose `deliveryAddress` contact, `receiverContact` or email matches. They are listed on
  their own; the buyer is never matched through them.
- One identifier can match several accounts (Google sign-in and phone sign-in are separate Firebase users), several
  enquiries and several gift orders. The preview lists each one, **unticked**. The admin ticks only what the confirmed
  requester owns (§5, Decided 6).
- Customers that are already erased (`erasedAt` set), deleted enquiries and already-scrubbed orders never match.

## 5. Server

### Routes

Four routes, all under the existing admin mount (`postgresAdmin.ts` `router.use(noStore, adminOnly)`): session check,
the same-origin `X-SKS-Auth` header and CSRF token (`identity.ts:289`), `no-store`. The guards and limits below apply to
all four. The identifier travels only in a POST body, never in a URL that platform logs would record (the list and retry
routes carry none).

JSON body limit: 1 KB on preview and retry, **4 KB on erase** (at most 60 UUIDs, about 2.4 KB, plus the hash and the
confirmation). A larger body is refused 400 INVALID_INPUT by the existing body-error handler, before any lookup.

| Route | Effect |
|---|---|
| `POST /api/v1/admin/customer-erasures/preview` `{identifier}` | Read only. Answers the plan below. Audited (§6). |
| `POST /api/v1/admin/customer-erasures` `{identifier, previewHash, customerRefs, enquiryIds, orderIds, confirm}`, with an `Idempotency-Key` header (UUID) | Erases exactly the ticked items. |
| `GET /api/v1/admin/customer-erasures` | The erasure list for §8: every erasure, newest first, with no personal data. `data` is `[{id, createdAt, admin, customers, enquiries, orders, followUpState}]`: `admin` is the administrator's display name (below), the three counts are numbers, and `followUpState` is `PENDING`, `DONE` or `FAILED`. |
| `POST /api/v1/admin/customer-erasures/:id/retry` (no body) | Runs the follow-up (§5 step 8) once now. Answers `{ data: { followUp: "done" \| "pending" } }`. A no-op that answers `done` when the erasure is already DONE; 404 for an unknown id. |

Extra guards on all four:
- **Super Admin with a recent sign-in:** `recentAdminAuth` (5 minutes), as the Super Admin management routes use,
  otherwise 403 REAUTH_REQUIRED. Any Super Admin may erase (§11, Decided 4).
- **Rate limit per admin uid, not IP:** 10 previews or list reads, and 5 erasures or retries, per 15 minutes. That stops bulk lookups of customers
  by email, and keys correctly whatever the proxy sends.
- **Shop-wide cap:** at most 10 erasures in any 24 hours, counted from `CustomerErasure.createdAt` inside the step 3
  transaction, **after** the shop-wide lock, so two requests can never both count 9. The 11th is 429
  ERASURE_DAILY_LIMIT, "10 erasures in the last 24 hours. Try again later." A stolen or careless admin session can't
  wipe the customer list. The preview shows how many are left today (a plain read, no lock).
- **Admin name:** the server turns `createdBy` into the administrator's display name: `Administrator.displayName` if
  set, else "Store owner" for the owner and "Super Admin" for anyone else, or "Former administrator" if the account is
  gone. It never falls back to an email or a uid.

### Preview answer

```json
{ "data": {
  "customers": [{ "ref": "3f2c…e1", "maskedEmail": "pr***@gmail.com", "maskedPhone": "******4321", "createdAt": "…",
                  "orders": 4, "openOrders": 0, "largeOrders": 1, "addresses": 2, "signIn": "google", "blocked": null }],
  "enquiries": [{ "id": "…", "createdAt": "…", "maskedEmail": "pr***@gmail.com", "maskedPhone": null, "source": "contact", "blocked": null }],
  "giftOrders": [{ "id": "…", "orderNumber": "…", "createdAt": "…", "maskedPhone": "******4321", "open": false, "large": false, "adminNote": true, "blocked": null }],
  "erase": ["name, email and phone on 1 account", "2 saved addresses", "3 enquiries", "contact details on 4 orders", "sign-in account"],
  "keep": ["4 orders: items, amounts, dates, state and PIN, for tax records", "payments and refunds",
           "on 1 order of ₹50,000 or more: the buyer's name and address, until the tax retention ends"],
  "erasuresLeftToday": 10,
  "previewHash": "<sha256 of the sorted matched customer ids, enquiry ids, gift-order ids and their counts>" } }
```

- Each list item has a tick box in §8, **unticked by default**. The erase and keep lists describe what the current ticks
  would do; the page recomputes them as boxes change, from the per-item counts.
- Enquiries never show their subject or message, and gift orders never show the buyer.

- The masks show the first two characters of an email's local part and the last four digits of a phone. The full values
  are never returned: the admin already typed the identifier.
- **`blocked` is per item**, on every customer, enquiry and gift order: `null`, or `{ "code": <code from §7>, "orders"?: [<order numbers>] }`,
  for example `{ "code": "OPEN_ORDER", "orders": ["SKS-1042"] }`. `orders` lists the order numbers behind OPEN_ORDER and
  PAYMENT_IN_REVIEW (an order number is not personal data). A blocked item can't be ticked, and the preview still lists
  it, so the admin can see why. ADMIN_ACCOUNT blocks every item the identifier matched.
- `largeOrders` counts the customer's orders of ₹50,000 or more, and a gift order's `large` is the same test (§5 step 5).
  `adminNote` is true when a matched gift order has an admin note: the erase leaves that note alone (it is the buyer's),
  so the page tells the admin "has an admin note, check it by hand".
- No match: `customers: []`, `enquiries: []`, `giftOrders: []`. The answer is the same shape, so it reveals nothing beyond "none".

### Erase steps

1. Validate the body. `confirm` must be exactly `DELETE`, otherwise 400 CONFIRMATION_REQUIRED. The three id lists are
   arrays of UUIDs, at most 20 each, without duplicates. All three empty is 400 NOTHING_SELECTED.
2. **Idempotency:** the request hash is sha256 of `previewHash` plus the sorted selection. If a `CustomerErasure` row has
   this key, answer its stored result (200). The same key with a different request hash is 409 IDEMPOTENCY_CONFLICT. Step 3
   repeats this check under the shop-wide lock.
3. Start **one transaction**, in this order:
   1. **The shop-wide lock first:** `SELECT … FROM "CustomerErasureGate" WHERE id = 1 FOR UPDATE`. It is a one-row table
      (§9), so the same code runs on the MySQL twin, which an advisory lock would not. It always comes before any
      customer row, so the lock order is fixed and can't deadlock. It serializes all erasures, which is fine at 10 a day.
   2. **Re-check the `Idempotency-Key` under it.** If a row has the key now (a parallel request that just committed),
      roll back and answer its stored result; the same key with another request hash is 409 IDEMPOTENCY_CONFLICT.
   3. **Then count** the erasures in the last 24 hours. 10 or more is 429 ERASURE_DAILY_LIMIT (§5 guards).
   4. Lock the matched `Customer` rows `FOR UPDATE` in id order (R15's customer lock), and the matched gift orders'
      buyers the same way. Recompute the matches, then:
      - a different `previewHash` is 409 PREVIEW_CHANGED: nothing changes, and the admin previews again;
      - any ticked ref or id that is not among the recomputed matches is 409 SELECTION_INVALID. The server never erases
        anything the identifier did not match, whatever the client sends.
4. Re-check §7 inside the lock for the **ticked** items only. Any hit is 409 with its code.
5. For the ticked customers: delete their `CustomerAddress` rows, pseudonymize `Customer` and every one of their orders'
   `deliveryAddress`, `adminNote` and `trackingNumber` (§3.1; `courierName` and `dispatchedAt` stay). Delete the ticked `CustomerEnquiry` rows. Pseudonymize the ticked gift
   orders' `deliveryAddress` the same way, and clear their `trackingNumber`, and leave their buyer and `adminNote` alone (the preview flags a gift order that has a note).
   - **Orders of ₹50,000 or more** (`totalPaise ≥ 5,000,000`) keep name and address in `deliveryAddress.invoice` until
     the retention ends, because CGST Rule 46 requires them on an invoice of that value to an unregistered buyer. Phone
     and email are erased from those orders now. What is kept depends on who is erased:
     - **the buyer's erasure** keeps the buyer's name and address, copied at erasure from the `Customer` row (`name` and
       `checkoutDetails`) before this step pseudonymizes it, plus the delivery address (street, city, state, PIN). For an
       order the buyer placed for themselves, the two are one person;
     - **a receiver's erasure** of a gift order keeps only the delivery address. The receiver's name, phone and email go.
       The buyer's own record is unchanged.

     Whether Rule 46(e) wants the receiver's address at all is an open question for the accountant (§11).
   - Set `DeliveryQuote.shortUrl` to null on every scrubbed order (§3.1).
6. **Unsent WhatsApp messages** of every scrubbed order: every row in QUEUED, and every row in SENDING whose lease has
   passed, becomes FAILED with `lastError = 'ERASED'`. This is an additive CHECK change: widen the `lastError` list.
   - A row SENDING inside its lease can't be stopped. The sender re-reads the order when it sends; with the contact gone
     it must end the row FAILED with `ERASED` and send nothing. Backend checks both senders (R8 `whatsapp.ts:155-161`
     and R16's) do this, with a test.
   - Rows for the shop (`WA_SHOP_NEW`) are left alone.
7. Insert one `CustomerErasure` row for the request:
   - fields: `id`, `idempotencyKey`, `requestHash`, `createdBy` (admin uid), `createdAt`, the result counts, the erased
     ids (customer, enquiry and order UUIDs, for the ledger), `followUpState` PENDING, `attempts` 0, `nextAttemptAt` now,
     `completedAt`;
   - and one `CustomerErasureAccount` row per ticked customer: `erasureId`, `customerId`, `firebaseUid` (the opaque
     uid, kept only until its follow-up is done), `sessionsCleared` false, `authDeleted` false;
   - plus the audit row (§6). Commit.
8. **After the commit, the follow-up** (the same code runs here and in the sweep):
   - add every erased id to `sks:erasure:ledger` (`SADD`, so a repeat is harmless);
   - for each account: read `sks:auth:owner:<sha256(uid)>`, delete the session it names, then that key, and set
     `sessionsCleared`. A missing key counts as cleared;
   - for each account: `revokeRefreshTokens(uid)`, then `deleteUser(uid)`, then set `authDeleted`.
     `auth/user-not-found` counts as deleted;
   - **DONE** only when the ledger write succeeded and every account has both `sessionsCleared` and `authDeleted`. Then
     clear the uids, set `followUpState` DONE and `completedAt`.
9. Answer 200 with `{ref, customers, enquiries, orders, followUp: "done" | "pending"}`. Never answer 5xx after the commit. The answer
   waits at most 10 s for step 8; past that it says `pending`, and the sweep finishes the follow-up. Retry has the same bound.

### Partial failure

| Fails at | Result | Recovery |
|---|---|---|
| Steps 1–7 (validation, lock, database) | Nothing changed. 400/409 as above, or 503 on a database error. | The admin retries. The idempotency key is only stored at commit. |
| Step 8, any part (ledger, sessions, Firebase) | The database is done; `followUpState` stays PENDING and the answer says `followUp: "pending"`. A session may live on until it is deleted. | The existing background sweep repeats the whole follow-up (each part is idempotent): every 15 minutes, with backoff, up to 20 attempts. Then FAILED, shown in §8 as "Follow-up still to finish", with a Retry button calling `POST /api/v1/admin/customer-erasures/:id/retry`. That route has the same guards (its body limit is 1 KB), is idempotent, is a no-op when DONE, and answers `{ followUp: "done" \| "pending" }`. Meanwhile the guard below refuses the session. |

**Sign-in guard:**
- While a `CustomerErasureAccount` row with that `firebaseUid` is not done (the column is indexed, §9), sign-in for the uid is refused with 401
  IDENTITY_REJECTED. Otherwise the `customer.upsert` in `firebaseIdentity.ts:100` would create a fresh customer for an
  account we are deleting. An old session of an erased customer gets 401 `SIGN_IN_REQUIRED`, the existing answer for an
  inactive customer: `activeCustomer` finds no customer row for the uid. The follow-up then deletes the session.
- After DONE, Firebase has no such uid. A later sign-in with the same Google account or phone gets a new uid and a new,
  empty customer, which is correct.

## 6. Audit

`AdminAuditEvent`, using the existing fields only:
- `actor` = admin uid; `requestId`; `occurredAt`.
- Preview: `action` `CUSTOMER_ERASURE_PREVIEWED`, `reference` null, `detail` `matches=<n> enquiries=<n> blocked=<n>`.
- Erase: `action` `CUSTOMER_DATA_ERASED`, `reference` the `CustomerErasure.id`, `detail` `customers=<n> orders=<n> giftOrders=<n> addresses=<n> enquiries=<n> notifications=<n>`.
- Follow-up result: `action` `CUSTOMER_ERASURE_FOLLOWUP_DONE` or `CUSTOMER_ERASURE_FOLLOWUP_FAILED`, same `reference`.
- Never the identifier, a name, an email, a phone, or the masked values.
- **No hash of the identifier is ever stored**, in any table, key, log or audit row: a SHA-256 of a 10-digit phone
  reverses in seconds. The hashes this spec stores cover only row ids and counts.
- The new code adds no error logging of its own. Errors go through the existing handler, which logs codes only.

## 7. Refusals and edge cases

The preview reports these for each matched item, and the erase refuses with 409 when a **ticked** item has one:
- **OPEN_ORDER:** a ticked customer has an order, or a ticked gift order is one, that is
  - AWAITING_QUOTE;
  - QUOTED and UNPAID with `heldUntil` in the future;
  - a FIXED order that is UNPAID with `heldUntil` in the future (a checkout in progress);
  - PAID with `dispatchedAt` null (paid, not yet sent).

  The admin finishes or cancels the order first. The preview names the open order numbers, which are not personal data.
- **PAYMENT_IN_REVIEW:** money is still moving or not yet checked, and the shop may need to contact the person. Any of:
  - an order in PAYMENT_REVIEW;
  - a `CommerceRefund` in UNCONFIRMED or PENDING;
  - an R16 `CommerceCapture` of the order whose reason is `UNVERIFIED`;
  - an R16 extra capture (reason `DUPLICATE_CAPTURE`, `QUOTE_SUPERSEDED` or `MULTIPLE_CAPTURES`) that is not fully
    refunded: its amount minus its refunds that haven't failed is above 0.

  The blocked item lists the order numbers.
- **ADMIN_ACCOUNT:** a matched `Customer.firebaseUid` equals any `Administrator.firebaseUid` (owner or Super Admin,
  active or revoked), or the identifier equals an `Administrator.email` or a live `AdminInvitation.email`. Admin accounts
  are never erased here; the owner removes a Super Admin in Super Admin management first. `deleteUser` is never called
  for a uid that is in `Administrator`; the step 8 code checks this again.
- **Guest enquiries** match by email or phone alone (§4), with or without a customer account.
- **Gift receivers:** a ticked gift order is scrubbed (§5 step 5); the buyer keeps their account and their other
  orders. An open gift order blocks like any other open order. Its `adminNote` is the buyer's and stays, so the preview
  flags a gift order that has one ("has an admin note, check it by hand").
- **Nothing found, or nothing ticked:** there is nothing to erase (400 NOTHING_SELECTED if sent). The preview's audit
  row records the lookup, and the admin tells the person we hold nothing they could confirm.
- **Concurrency:** two admins erasing the same person. The row lock in step 3 serializes them; the second gets 409
  PREVIEW_CHANGED, or its own replay.
- **New data during the request:** a new enquiry or order after the preview changes the hash (409 PREVIEW_CHANGED).
  One that arrives after the commit is new data and needs a new request.

## 8. Admin page

A section in Super Admin tools named **"Delete a customer's data"**, visible only to Super Admins. Frontend builds it
to the a11y rules in AGENTS.md: labelled field, errors tied to it, focus moved to the result, 44 px targets.

1. One field, "Email or phone", and a **Find** button.
2. The preview: three groups (accounts, enquiries, gift orders), each item masked, with a tick box, **all unticked**,
   and the refusal reason next to an item that can't be erased, with the order numbers from `blocked.orders` (its box is
   disabled). A gift order that has an admin note shows "has an admin note, check it by hand". Under them, the **Erase** and
   **Keep** lists in plain words for the current ticks, and "Erasures left today: n".
3. Confirmation: "Type DELETE to erase the ticked items. This can't be undone." The button stays disabled until at
   least one item is ticked and the text matches.
4. Result: "Erased. Follow-up: done" (or "pending, retrying").
5. **All erasures**, newest first, for the owner and every Super Admin: date, the administrator's display name (never a uid), the counts, and the follow-up
   state, with Retry on a FAILED one. No personal data.

The identifier never goes into the URL or browser storage. The field has `autocomplete="off"` and is cleared once the
result shows.

## 9. Database changes (additive)

- `Customer.erasedAt` timestamptz null.
- New tables `CustomerErasure` and `CustomerErasureAccount`, with the fields in §5 step 7. `idempotencyKey` is UNIQUE.
  Index on `(followUpState, nextAttemptAt)` and on `createdAt` (the daily cap), and on `CustomerErasureAccount.firebaseUid`
  (the sign-in guard reads it on every sign-in; a plain index, so it also works on the MySQL twin). A CHECK holds `followUpState` to
  PENDING, DONE or FAILED. On DONE every account row's `firebaseUid` is null; the follow-up code enforces that in the same
  update, and a test covers it.
- Widen the `CommerceNotification_last_error` CHECK with `ERASED`.
- New one-row table `CustomerErasureGate` (`id` = 1, seeded by the migration, never updated). It exists only to be locked
  `FOR UPDATE` as the first step of every erasure (§5 step 3).
- No data migration. This release needs its own line in the migration recovery runbook.
- As built (migration `20261214000100_customer_erasure`, one BEGIN/COMMIT): `DeliveryQuote_link_when_live_v2` replaces
  `DeliveryQuote_link_when_live`, so a live quote keeps its `linkId` but may have a null `shortUrl` (§3.1). Each new
  CHECK goes on before the old one comes off. The scrubbed `deliveryAddress` keeps the key `pincode`, not `pin`: every
  existing reader (the admin order list, zones, quotes) reads `pincode`.

**Repair line** for `20261214000100_customer_erasure` (R16's N3 form). Because the migration is one transaction, the
gate table exists only if it committed. The line takes Prisma's lock 72707369 first, then marks the attempt finished if
`CustomerErasureGate` is there, or rolled back if it is not. In any other state it changes nothing.

```
echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($q$public."CustomerErasureGate"$q$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261214000100_customer_erasure$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261214000100_customer_erasure$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
```

**Erasure ledger and restores (E1).** A database restore brings erased rows back. The ledger in Redis
(`sks:erasure:ledger`, §3.2) is outside the database, so it survives:
- At **startup** the API syncs the ledger and the database both ways, before it serves or runs anything:
  1. **Wait for Redis.** The ledger read is retried with backoff until Redis answers, as the rate-limit store's init
     does. There is no give-up: while it waits, nothing below starts, and `/health/ready` stays 503, so the site never
     reopens with erased data back. It logs `erasure_ledger waiting` at most once a minute, and nothing else.
  2. **Database to ledger:** `SADD` the erased ids held in the `CustomerErasure` rows (customer, enquiry and order ids)
     into the ledger. This refills a Redis that was flushed or replaced.
  3. **Ledger to database:** re-apply every ledger id:
     - every `customer:` id still holding personal data is pseudonymized again, with its addresses and orders (§5 step 5);
     - every `enquiry:` id that exists again is deleted;
     - every `order:` id is scrubbed again, and its unsent WhatsApp rows (QUEUED, or SENDING past the lease) become
       FAILED `ERASED` (§5 step 6), so a restored QUEUED row is never sent.

  Each step is idempotent and cheap on a small ledger. The only line logged is `erasure_ledger reapplied=<n>`.
- **Nothing runs before the sync ends.** Until step 3 finishes, every `/api` route answers 503 (a gate middleware first
  in the chain, before the limiters and the routes) and `/health/ready` answers 503. The background loops start only
  after it: the WhatsApp sender (R8), the R16 quote sweep, and the erasure follow-up sweep (§5). A restored database
  that is already live could otherwise message an erased person before the sync reached them.
- **Runbook step**, added to the migration recovery runbook: "After any database restore, start the API and check
  the startup line `erasure_ledger reapplied=<n>` before reopening the site."
- Firebase accounts are not in the database, so a restore can't bring them back. A restored `CustomerErasureAccount`
  row that is not done just runs its follow-up again, which is harmless.
- A Redis move (Upstash, or the Hostinger plan) must copy `sks:erasure:ledger`. This goes into the move checklist.

**MySQL twin (Hostinger branch):**
- The same columns, with `CHAR(36)` UUIDs and `DATETIME(3)` times.
- The CHECKs as MySQL 8 / MariaDB CHECK constraints, which the twin already uses.
- The JSON scrub builds the new `deliveryAddress` value in the app and writes it whole, not with `JSON_SET`, so both
  databases run the same code path.
- Matching compares the normalized values (§4) with a binary collation (`utf8mb4_bin`), so MySQL's case- and
  accent-insensitive default never matches more than Postgres does.
- `SELECT … FOR UPDATE` for step 3 (the gate row first, then the customers), with no `RETURNING`, no advisory lock and
  no partial indexes.
- The twin test runs the same cases as Postgres.

## 10. Tests (write them first, red then green)

The `server/*.test.mjs` integration style is used, on a disposable Postgres plus Redis, plus the MySQL twin:
1. Preview requires a Super Admin, a recent sign-in, origin and CSRF. Each missing piece gets its own refusal. A
   customer session gets 403.
2. Preview never returns a full email or phone, and nothing it does puts the identifier into logs or URLs. The test
   captures the logger output and finds no identifier or masked value, including a forced database error during
   preview and during erase. No table, key or audit row holds the identifier or any hash of it. The GET list and the Retry answer carry only the
   fields in §5: no name, email, phone, uid or masked value.
3. Matching:
   - Gmail dots and `+tag` forms match, and `googlemail.com` matches `gmail.com`;
   - on any other domain, `a.b@example.com` does **not** match `ab@example.com`, and `x+1@example.com` does not match
     `x@example.com`;
   - upper case on either side matches, because stored values are normalized too;
   - `+91` and a leading 0 on the phone;
   - matches found only through checkout details;
   - two Firebase users for one email;
   - an already-erased customer never matches;
   - a gift order's receiver phone lists the order as a gift order, never its buyer;
   - the same cases on the MySQL twin, which proves the binary collation;
   - the auditor's pairs: seed the stored side with dots, `+tags`, upper case and `googlemail`, search with the plain
     form, then the reverse; and a non-Gmail dotted address that must not match.
4. Erase happy path: every row in §3.1 ends as the table says. The test dumps the customer's rows and asserts no
   seeded name, email, phone, street or note remains in any table (a full-text scan of the test database).
5. Order totals, lines, payments, refunds, opt-in times and dispatch fields (`dispatchedAt`, `courierName`) are
   byte-for-byte unchanged. `trackingNumber` is null on every scrubbed order.
6. Each refusal in §7: OPEN_ORDER for each listed state, PAYMENT_IN_REVIEW (an order in review, an UNCONFIRMED or PENDING refund, an `UNVERIFIED` capture, and an extra capture of
   each of the three reasons that is not fully refunded), and ADMIN_ACCOUNT. Each also has a
   "just outside" case: a CANCELLED order, a sent order, an `APPLIED` capture and a fully refunded extra capture pass.
7. PREVIEW_CHANGED when an enquiry arrives between preview and erase. Idempotent replay of the same key returns the same
   body with no second audit row. The same key with another hash is 409.
8. WhatsApp: QUEUED and lease-expired SENDING rows become FAILED `ERASED`, and SENT rows are untouched. A sender
   claiming a row of an erased order sends nothing.
9. Firebase fake: success; `user-not-found` counts as done; an error leaves PENDING, the sweep retries, it ends FAILED
   after 20 attempts, and the Retry route recovers it. `deleteUser` is never called for an admin uid.
10. Sign-in guard: a PENDING uid gets 401 on sign-in and on an existing session, and no new `Customer` row appears.
11. A database failure inside the transaction leaves everything unchanged (inject a failure at step 6).
12. Rate limits are per admin uid: the 11th preview in 15 minutes gets 429, and another admin is unaffected.
13. Selection:
    - nothing ticked is 400;
    - a ref or id outside the recomputed matches is 409 SELECTION_INVALID and changes nothing;
    - an unticked account, enquiry or gift order is untouched;
    - the same key with another selection is 409 IDEMPOTENCY_CONFLICT.
14. The 11th erasure in 24 hours across all admins gets 429 ERASURE_DAILY_LIMIT, and the 24-hour window rolls. Two parallel erasures (different admins, different people) at a count of 9: exactly one
    succeeds and the other gets 429, in either arrival order. Two parallel requests with the same `Idempotency-Key` give one
    erasure and the same stored answer.
15. Follow-up: a failing session delete keeps the erasure PENDING even after Firebase succeeds; the sweep retries
    both, and it is DONE only when both are done. With Redis failing and Firebase succeeding, a request with the old
    session gets 401 and no new `Customer` row appears.
16. Gift receivers: a ticked gift order is scrubbed, while its buyer's account, other orders and `adminNote` are
    unchanged. An open gift order is 409 OPEN_ORDER.
17. Ledger: after an erasure, restore a database dump taken before it, restart, and check that every erased row is
    erased again and the startup line counts them. With Redis unreadable, `/health/ready` and every `/api` route stay 503, no background loop has started, and the read is
    retried until Redis answers. A restored QUEUED WhatsApp row for an erased order is FAILED `ERASED` before the sender
    starts and is never sent. A flushed ledger is refilled from the `CustomerErasure` rows at startup.
18. An order of ₹50,000 or more keeps the recipient's name and delivery address and loses its phone and email; an order
    of ₹49,999 keeps neither. For a gift order of ₹50,000 or more: the buyer's erasure keeps the buyer's name and address
    (copied at erasure) and the delivery address; a receiver's erasure keeps only the delivery address; in both, the phone
    and email are gone.
19. Body limits: an erase body with 20 + 20 + 20 UUIDs, the hash and the confirmation is accepted (under 4 KB); one over
    4 KB is 400 INVALID_INPUT before any database read; preview and retry refuse a body over 1 KB.
20. Contract shapes: the preview, list and retry answers have exactly the fields in §5. Per-item `blocked` is `null` or
    `{code, orders?}`, with `largeOrders`, `large` and `adminNote` present. The list's `admin` is a display name, never a
    uid or an email; an admin with no display name shows "Super Admin". `followUpState` is one of the three values.
    Retry answers `{followUp}`.

## 11. Decided (master, 12 Dec)

1. **Deadline:** the shop replies within 30 days. The tool erases at once; the 30 days cover the shop's handling.
2. **Retention:** the privacy page says records are kept "as long as tax and accounting laws require", with no number
   of years. The 8 years in assumption 3 stays internal.
3. **Backups:** the privacy page says backups are kept for a limited time until they roll over. That is true only
   because the ledger re-applies erasures after a restore (§9).
4. **Who may erase:** any Super Admin with a recent sign-in, within the shop-wide cap of 10 a day (§5), and every
   erasure is listed for the owner (§8).
5. **Identity:** the shop acts only on a request that comes from, or is confirmed through, the email or phone on file.
   A phone request is confirmed by a reply from the number on file (WhatsApp or SMS) or by calling that number back,
   never by an inbound caller ID. This is a shop procedure; §8's page reminds the admin of it above the Find field.
6. **Shared phones:** nothing is erased by default. The admin ticks only the accounts, enquiries and gift orders that
   the confirmed requester owns (§4, §5).

### Open owner items (the accountant)

Not blockers for the build. The rules above stay until the owner brings an answer.
- **CGST Rule 46(e) on gift orders:** whose name and address the invoice needs at ₹50,000 or more when the buyer and the
  receiver differ. The spec keeps the buyer's name and address plus the delivery address on a buyer's erasure, and only
  the delivery address on a receiver's (§5 step 5).
- **Composition scheme (Rule 49):** a shop under it issues a bill of supply, and the ₹50,000 rule may not apply at all, so
  nothing would need keeping. No build change is needed either way; the accountant says which applies.

## 12. Out of scope (V2)

- Customer self-service deletion from the account page. It needs its own identity proof and a cooling-off period.
- Data export (a copy of the person's data).
- Automatic deletion of old orders after the retention period, including erasing `deliveryAddress.invoice` (the kept
  ₹50,000 name and address) when it ends.
- Erasing data at Razorpay or Meta: each has its own request process, linked from the privacy page.

## 13. Boundaries for Backend

- **Always:**
  - additive migrations, with a runbook line;
  - the existing admin guards;
  - the database part in one transaction;
  - no identifier in logs, URLs or audit rows;
  - tests first, on disposable data.
- **Ask first:** any change to order, payment or refund rows beyond §3.1; any new Firebase call other than
  `revokeRefreshTokens` and `deleteUser`.
- **Never:**
  - run it against production data in tests;
  - delete an order, payment or refund row;
  - erase or disable an `Administrator`;
  - return full contact details in the preview.

Success criteria: §10's twenty tests pass on Postgres and on the MySQL twin. The auditor passes the code. The Tester runs
one real erasure on a seeded test account on the live site (made for the test, never a real customer) and confirms the
sign-in account is gone from Firebase.

## Revisions

- Rev 1, 1274409 (12 Dec): first spec.
- Rev 2 (12 Dec): the auditor's PASS with changes (E1–E6, I1–I8) and the master's decisions.
  - E1: an erasure ledger in Redis, re-applied at startup before readiness; a runbook step; Redis moves copy it (§3.2, §9).
  - E2: tick boxes, all unticked by default; the server erases only ticked items it matched itself (§4, §5, §8).
  - E3: Gmail folding only for gmail.com and googlemail.com; both sides normalized; binary collation on MySQL (§4, §9, §10).
  - E4: a shop-wide cap of 10 erasures in 24 hours; every erasure is listed (§5, §8).
  - E5: the sweep retries the session delete too; DONE needs the ledger, sessions and Firebase (§5).
  - E6: gift receivers' orders are listed and scrubbed when ticked; open ones block (§3.1, §4, §5, §7).
  - I1 session photo URL (§3.2); I2 `shortUrl` nulled (§3.1, §5); I3 orders of ₹50,000 or more keep name and address
    (§3.1, §5); I4 no hash of the identifier and no own error logging (§6, §10); I5 phone confirmation (§11);
    I6 the page keeps the identifier out of URLs and storage (§8); I7 analytics named on the privacy page (§3.4);
    I8 the 8 years stay internal (§11).
  - §11 is now the master's decisions.
- Rev 2.1 (14 Dec): the auditor's L1–L4 and Info items, Frontend's five contract points (screen 0d88405), and nits.
  - L1: startup waits for Redis and syncs both ways (database ids to the ledger, then the ledger to the database, with
    unsent WhatsApp rows), while every `/api` route stays 503 and the background loops wait (§9). Test 17 adds two cases.
  - L2: a one-row `CustomerErasureGate` lock is taken first in step 3, then the idempotency re-check, then the cap count
    (§5, §9). Test 14 adds two parallel cases.
  - L3: PAYMENT_IN_REVIEW covers R16 `UNVERIFIED` captures and extra captures that are not fully refunded (§7, test 6).
  - L4: a 4 KB body limit on erase; 1 KB on the others (§5, test 19).
  - Info: index on `CustomerErasureAccount.firebaseUid` (§9); `trackingNumber` nulled (§3.1); the admin-note flag on gift
    orders (§5, §7); the gift-order invoice rule by who is erased (§5 step 5, test 18); `deliveryAddress.invoice` erased at
    the end of retention is V2 (§12); the accountant's two questions are open owner items (§11).
  - Frontend's contract: the list shape and the display name; per-item `blocked`; `largeOrders`, `large`, `adminNote`;
    the retry answer (§5, §8, test 20).
  - Nits: "four routes" with the guards on all four; the "no match" example has `giftOrders: []` (and `enquiries: []`); the
    429 text drops "or ask the owner"; three stale §11 references now point at the decided items.
- Rev 2.1, auditor PASS with L5 (14 Dec): the admin name is `Administrator.displayName`, else "Store owner" or
  "Super Admin", never the Super Admin page's label, which falls back to the Gmail address (§5, test 20).
- As built, Backend (14 Dec): the repair line for `20261214000100_customer_erasure` and the as-built notes in §9. The
  scrubbed `deliveryAddress` keeps the key `pincode`. An old session of an erased customer gets 401 `SIGN_IN_REQUIRED`,
  the existing code for an inactive customer, and a new sign-in gets 401 `IDENTITY_REJECTED`.
