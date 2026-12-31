# Catalog API and proposed commerce contracts

## Health endpoints

`GET /health/live` confirms the API process is serving requests. `GET /health/ready` returns 200 when the selected mode is ready and 503 when a dependency is unavailable. In foundation mode, readiness checks the migrated PostgreSQL schema and Redis. Both responses are uncached and expose no credentials or dependency errors.

## Firebase identity

In configured foundation mode, `POST /api/v1/auth/session` accepts `{idToken,intent,captchaToken}` where intent is `customer` or `admin`. Legacy `auto` requests use customer sign-in. When the shop has the security check (production always does), every sign-in needs a fresh `captchaToken` from `GET /api/v1/auth/captcha`'s site key: a missing or refused token is 403 `CAPTCHA_REQUIRED` and does not count toward the network's sign-in limit (refusals after a passed check do); a provider failure is 503 `CAPTCHA_UNAVAILABLE`. Administrator sign-in without a configured check is 503. Customer and auto sign-ins verify the token for the `customer_login` action and administrator sign-in for `login`, so a token solved on one form can't be used on another. Customers sign in with Google or a verified email and password only (phone, anonymous and custom tokens are 401 `IDENTITY_REJECTED`); only Google can be an administrator. `GET /api/v1/auth/me` reads the customer session and `GET /api/v1/auth/me?intent=admin` reads the administrator session. The response includes the validated role, expiry and CSRF token, or `data: null`. `GET /api/v1/auth/admin` requires the current Super Admin session. `POST /api/v1/auth/logout` ends the current customer session. Add `?intent=admin` to end the current administrator session. `POST /api/v1/auth/session/revoke` revokes the signed-in identity's application and Firebase refresh sessions. Use `?intent=admin` when initiating it from the administrator session. POST requests require the configured exact `Origin` and `X-SKS-Auth: 1`. Authenticated mutations also require the current `X-CSRF-Token`. Responses are uncached.

## Persistent catalog and admin product edits

The SQLite preview also accepts `POST /api/v1/inquiries` from contact and support forms. Send `{name,email,subject,message,location?}` with `X-Inquiry-Request: 1` and a UUID `Idempotency-Key`. Optional location contains `{country?,state?,city?,pincode?}`. Only the acknowledgement reference is public. The preview admin lists submitted records at `GET /api/v1/admin/inquiries` and saves `{status}` with authenticated `PATCH /api/v1/admin/inquiries/:id`. Status choices are New, In review and Resolved. This inbox is separate from enterprise foundation mode.

Address suggestions use GET endpoints under `/api/v1/locations`. `countries` returns names, ISO country codes and, as `dial`, the dialling code as 1-4 digits without the plus (`{ "name": "India", "code": "IN", "dial": "91" }`; left out for a country without a valid code), `states?country=IN` returns state names and codes, `cities?country=IN&state=TN` returns locality names, and `postalcodes?country=IN&state=TN&city=Chennai` returns codes. Postal-code searches also accept `prefix` and return up to 100 distinct codes. Customers can type locations missing from the suggestions. Postal-code suggestions do not determine delivery eligibility. Geographic data is provided by [CountryStateCity](https://github.com/dr5hn/countries-states-cities-database) under ODbL 1.0.

### PostgreSQL order and stock pilot

With foundation mode and Firebase identity configured, customers can call `GET /api/v1/orders?cursor=…` and `GET /api/v1/orders/:id`. History is scoped to the verified Firebase account that owns each order. The local Firebase workspace includes captured legacy SQLite orders when the saved snapshot has the same verified account ID. Orders without a saved owner are excluded. `POST /api/v1/orders` remains limited to the loopback PostgreSQL checkout pilot with `ORDER_TEST_DATA=1` and requires same-origin and CSRF headers and a UUID `Idempotency-Key`.

POST accepts `{address:{recipient,contact,email?,street,city,state,country?,pincode,giftMessage?,receiverContact?},date,slotId,items:[{sku,quantity}],whatsappOptIn?}`. For a gift, `contact` is the buyer's own number and `receiverContact` (+91 and ten digits) is the receiver's, for the courier; it is refused without `giftMessage` (`400 INVALID_INPUT`). If provided, the country must be India. The server checks the date and slot against synthetic delivery rules, uses PostgreSQL catalog prices, and requires an explicit inventory row for every SKU and date. The fixture uses the selected delivery date as the dispatch date. An accepted order has a 15-minute hold and a 30-minute unpaid expiry. Responses show `AWAITING_PAYMENT`, `HOLD_EXPIRED`, or `EXPIRED`. Replaying the same key and input returns the original order. Reusing the key with different input fails. The existing Razorpay preview remains separate from these orders.

### PostgreSQL Razorpay pilot

The order pilot can run with `PAYMENT_TEST_DATA=1` and server-only Razorpay test credentials. `POST /api/v1/payments/attempts` accepts `{orderId}`; the server creates at most one provider order from the saved total. The order ID is the idempotency boundary for attempts. It answers 201 when it creates the provider order and 200 when the order already has one, including one found after an unconfirmed attempt. It answers 400 `INVALID_INPUT` for a missing or malformed order ID, 404 `ORDER_NOT_FOUND` for an unknown order or another customer's, and 409 `HOLD_EXPIRED` when an order without a provider order has passed its stock hold. While another attempt for the same order is in progress, and for up to 30 seconds after a provider create whose result is unknown, it answers 409 `PAYMENT_UNCONFIRMED`: wait a few seconds and retry. It answers 503 `PAYMENT_UNCONFIRMED` when Razorpay fails or times out, or when its answer for this order is doubtful; nothing is created twice, and a later attempt looks for the order first. When the database is busy it answers 503 `DEPENDENCY_UNAVAILABLE` with `Retry-After`. `POST /api/v1/payments/verify` also accepts the three Razorpay callback fields. `GET /api/v1/payments/attempts/:id/status` uses the internal order ID. These routes require the order owner's session, with CSRF required for writes.

The signature is verified before fetching and matching the provider capture. A signed raw `payment.captured` webhook can reach `POST /api/v1/webhooks/razorpay` through an approved test endpoint. The webhook records its event ID and body digest in the same transaction as the capture. A valid capture before hold expiry marks the order paid and consumes stock together. Late captures and amount or currency mismatches enter payment review. A provider-order create with an unknown result leaves the order without a provider order, and reconciliation checks only orders that have one. The customer's next attempt, after the 409 wait, finds that provider order by receipt and binds it, or creates one if Razorpay has none.

### WhatsApp order confirmation

When an order is paid, a customer who opted in gets one WhatsApp message (docs/whatsapp-order-messages-spec.md, revision 2). It is off unless the server is fully configured. The payment code does not send or queue it: a background sender finds paid, opted-in orders paid in the last 24 hours.

| Where | Field | Behavior |
| --- | --- | --- |
| `POST /api/v1/orders` body | `whatsappOptIn` (optional boolean, default false) | Part of the strict schema. A non-boolean is 400 `INVALID_INPUT`. True is part of the idempotency intent: replaying a key with true after absent or false, or the reverse, is `ORDER_CHANGED`; false and absent are the same. The opt-in is stored only while the feature is on and the order has no gift message; otherwise true is accepted and ignored. |
| `GET /api/v1/auth/checkout-profile` → `data` | `whatsappOrderMessages` (boolean) | True only while the feature is on and fully configured. The checkout shows the WhatsApp box only when it is true. |
| `GET /api/v1/payments/attempts/:id/status` → `data` | `whatsappOptIn` (boolean) | True when the opt-in was stored for this order. The success page uses it for its WhatsApp line. |
| Admin order list and detail (`GET /api/v1/admin/orders`, `GET /api/v1/admin/orders/:id`) | `whatsapp`: `{state,lastError}` or null | null means only that the customer did not opt in. An opted-in order with no message row reads `{state:'QUEUED',lastError:null}` only while a message can still come: unpaid and not expired, in payment review, or paid within the last 24 hours. Otherwise it reads `{state:'FAILED',lastError:'NOT_ELIGIBLE'}` (unpaid and expired) or `{state:'FAILED',lastError:'GAVE_UP'}` (paid more than 24 hours ago). `state` is `QUEUED`, `SENDING`, `SENT` or `FAILED`. `lastError` is null or one code from the list below, never provider text, the phone number or the token. |

`lastError` codes: `NOT_WHATSAPP_USER`, `INVALID_NUMBER`, `TEMPLATE_ERROR`, `RATE_LIMITED`, `PROVIDER_ERROR`, `AUTH_ERROR`, `TIMEOUT`, `NOT_ELIGIBLE`, `GAVE_UP`. `RATE_LIMITED`, `TIMEOUT` and `PROVIDER_ERROR` on a server or network error are retried with backoff. `AUTH_ERROR` is retried after 30 minutes. The rest are final. Every message gives up as `GAVE_UP` after 8 attempts or 24 hours after payment.

Apart from `whatsappOptIn` on the status endpoint, checkout and payment responses never change because of WhatsApp, and a WhatsApp failure never fails them.

With `VITE_POSTGRES_CHECKOUT=1`, the storefront uses the authenticated order and payment endpoints and shows the saved order in customer history. Build that frontend with Firebase public web settings and point its same-origin API proxy at the foundation server. Enable the order and payment pilot flags first. The standard build keeps the original preview flow.

Super Admin refunds use these routes:

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/admin/refunds` | 200 with captured orders, the amount still refundable and their latest refunds. |
| `POST /api/v1/admin/refunds` with an `Idempotency-Key` header and `{orderId, amountPaise, reason, cancel?}` | 201 when Razorpay confirms the new refund, 202 when it is saved but not yet confirmed. A same-key retry returns 200 with the saved refund, or 202 while it is still unconfirmed. 24 hours after the request, a same-key retry of an unconfirmed refund returns 200 with state `UNCONFIRMED` and sends nothing. 400 `INVALID_INPUT`, also 413 `INVALID_INPUT` for a body over 4 KB and 415 `INVALID_INPUT` for a compressed body or an unsupported charset. 409 `PAYMENT_UNAVAILABLE`, `REFUND_CHANGED` (the key was used for a different request) or `REFUND_LIMIT`; with `cancel` also `NOT_PAID` and `ALREADY_CANCELLED`. |
| `POST /api/v1/admin/refunds/:id/check` | 200 with the refund's current state. 400 `INVALID_INPUT` when the refund ID is malformed. 404 `REFUND_NOT_FOUND`. 409 `REFUND_CHECK_IN_PROGRESS` while another check of the same refund runs, or shortly after a Razorpay request whose result is unknown; try again shortly. 503 `REFUND_UNCONFIRMED` when Razorpay could not confirm it. |

**Cancel with a refund** (docs/cancel-and-code-owners-spec.md). `cancel: "customer" | "shop"` also cancels the paid order in the same transaction as the refund row. Without `cancel` nothing changes: part of the money goes back and the order goes on.
- The same cancel again (same side, same amount), whatever the key, answers the stored refund: 200, or 202 while it is unconfirmed. It writes nothing and never calls Razorpay; use `/check` for that. Another amount or side is `ALREADY_CANCELLED`, and the first key reused for a different request, or without `cancel`, is `REFUND_CHANGED`.
- `amountPaise` is what goes back now. It may be 0 only with `cancel`; then there is no refund and no Razorpay call, and the answer is `{data: null}`, 201 the first time and 200 for a repeat. `cancel` together with `providerPaymentId` is 400.
- The order stores the time, the reason (`customer_asked` or `not_deliverable`) and the total that goes back, part refunds from before the cancel included. The audit event `Order cancelled` names the amount, and also the rule's amount (`shared/cancelRule.ts`) when the admin chose another one.
- Parcel not sent: the grams go back to every sweet that has an amount left at that moment. If the admin typed that amount after the order, it can be too high; correct it in the product. Parcel sent: the stock stays as it is.
- The courier charge is a payment of its own and is never part of these amounts. `courierRefundDue` on the admin order says when to refund it in Razorpay: the order was refunded in full, cancelled before it was sent, or cancelled before the charge was paid. After that, `POST /api/v1/admin/orders/:id/courier-refunded` (no body) turns it off: 200 `{data: {courierRefundedAt}}`, the same time again on a repeat; 404 `NOT_FOUND`; 409 `NOT_DUE` when nothing is due. It moves no money, writes the audit event `Courier charge refunded`, and takes the charge out of the sales report. The admin order also shows `courierRefundedAt`, or `null`.
- An open courier link is closed. "Mark as sent" and a new courier charge answer 409 `ORDER_CANCELLED`, and the order leaves the "to send" list.
- Cancelled or not, an order whose own payment includes a delivery charge (`deliveryPaise` above 0) takes no courier charge: 409 `DELIVERY_ALREADY_PAID`.
- When Razorpay refuses the refund (`FAILED`), the order stays cancelled and the money is still owed. Send exactly `cancel.missingPaise` again as a normal refund, without `cancel` and with a new key.

Both POST routes answer 503 `DEPENDENCY_UNAVAILABLE` with `Retry-After` when the database is busy. Retry with the same `Idempotency-Key`: the refund may already have reached Razorpay, and a same-key retry never creates a second one, while a new key could.

Super Admin `GET /api/v1/admin/payment-review` lists the latest 100 unresolved payment attempts and anomalies, including the scheduled check count. `POST /api/v1/admin/payment-review/:id/reconcile` checks Razorpay for capture on a known provider order and applies the same guarded transaction. Missing provider order IDs and multiple captures require manual investigation.

The separate local worker can be started with `node --env-file=.env.foundation --run start:payment-reconciler` after building the API and deploying migrations. It checks pending orders first after 10 minutes, then at 15-minute intervals for up to 24 hours. Each sweep claims at most 10 attempts with known Razorpay IDs. A transient provider failure leaves the next check scheduled. Older and unbound attempts remain in admin review. Refunds are a separate workflow.

Foundation mode can serve the public catalog from PostgreSQL when `CATALOG_SOURCE=postgres` is set. The existing category, listing and detail routes retain their public envelopes. Products must be published with all three supported variants to appear in that storefront. The local SQLite preview keeps its separate admin write path.

Run the API on Node.js 22.13 or newer for built-in SQLite support. The API seeds missing products from the storefront catalog on startup and preserves existing edits. The default database is `server/data/catalog.sqlite`. Set server-only `CATALOG_DB_PATH` to a file on persistent storage for an environment where the working directory is ephemeral. Back up that file using a consistent database snapshot.

`PATCH /api/v1/admin/products/:id` updates an existing product. Send the admin session cookie, `X-Admin-Request: 1`, and a JSON body with `name`, `category` and `pricePaise`. The price object must include integer paise for each of `250g`, `500g` and `1kg`. Optional `description` changes the product description. Send either `image` for a product asset path or HTTPS URL, or `imageData` for a base64 JPEG, PNG or WebP up to 2 MiB. Uploads are decoded, resized and stored as WebP in the catalog database. The resulting content-addressed image URL is served by the catalog API. The edit keeps the product ID, URL slug and SKUs and records the actor, timestamp and before/after values.

The admin Products page loads and writes through the same catalog API used by the storefront. The local storefront refreshes on load, window focus and a save from another tab, and updates saved bag display prices by product ID. To enable this in another environment, build the frontend with `VITE_CATALOG_API_ENABLED=1` and route same-origin `/api/v1` requests to the persistent API, including uploaded image URLs. The frontend starts with bundled data and retains the last usable catalog if the API is unavailable. Prerendered metadata is generated from the bundled catalog at build time.

Authenticated product management uses `POST /api/v1/admin/products` to add products, `PATCH /api/v1/admin/products/:id` to edit, and `DELETE /api/v1/admin/products/:id` to archive. Create requires a description and image. Set `bestSeller` to control placement on the homepage. Archiving removes the product from public reads while retaining its ID, URL allocation and history.

### Admin categories

Add, rename, delete and restore categories, and set or remove their pictures (docs/category-management-spec.md). Every route is admin only and `no-store`, with the same session, origin and CSRF guards as other admin writes: 401 and 403 as for those, and 429 from the admin rate limit. `:slug` must be lowercase words joined by single hyphens, at most 120 characters, or the route answers 400 `INVALID_INPUT` before reading the body. Slugs never change, also on rename. Every change writes one audit event in the same transaction, with the slug as its reference.

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/admin/categories` | 200 `{"data":[{"name","slug","image","customImage"}]}` for active categories in creation order. `image` is the picture the shop shows: the admin picture, else the built-in one for the five shop categories, else the default for that slug, else `/brand/indian-sweets-hero.webp`. `customImage` is true when an admin picture is set. |
| `POST /api/v1/admin/categories` with `{"name"}` (JSON, at most 1 KB) | 201 `{"data":{"name","slug"}}`. The name is 1 to 80 characters after trimming, without control characters; the slug is made from it. 400 `INVALID_INPUT` otherwise. 409 `CATEGORY_EXISTS` when an active category has that slug or the same name in any letter case. When a deleted category has that slug, it comes back with the typed name and its old picture, and the audit event is "Category restored" instead of "Category created". |
| `PATCH /api/v1/admin/categories/:slug` with `{"name"}` (JSON, at most 1 KB) | 200 `{"data":{"slug","name"}}`. Same name rules as POST. 409 `CATEGORY_EXISTS` when another active category has the name; a deleted category's name is free. 404 `NOT_FOUND` for an unknown or deleted category. |
| `DELETE /api/v1/admin/categories/:slug` | 204. A soft delete: the category leaves the admin and public lists, and the row stays for order history and archived products. 409 `CATEGORY_IN_USE` "Move or archive this category's products first." while any active product uses it. 404 `NOT_FOUND` for an unknown or already deleted category. |
| `PUT /api/v1/admin/categories/:slug/image` with `{"imageData":"data:image/(jpeg\|png\|webp);base64,..."}` (JSON, at most 3 MB) | 200 `{"data":{"slug","name","image","customImage":true}}`. The picture must decode to at most 2 MB, match its stated type and have one frame; it is resized and stored as WebP in Cloudinary. 400 `INVALID_INPUT` for any other body shape, 400 `INVALID_IMAGE` "Use a JPEG, PNG or WebP picture up to 2 MB." for a picture that fails those checks, 404 `NOT_FOUND` for an unknown or deleted category (checked before any upload), 413 `INVALID_BODY` for a body over 3 MB, 415 `INVALID_BODY` for a compressed body, 503 `MEDIA_UNAVAILABLE` when the upload fails. The admin is checked again after the upload. |
| `DELETE /api/v1/admin/categories/:slug/image` | 200 `{"data":{"slug","name","image","customImage":false}}` with the built-in or default picture. Safe to repeat: a repeat changes nothing and writes no audit event. 404 `NOT_FOUND` for an unknown or deleted category. |

The public `GET /api/v1/categories` keeps its shape and shows the same `image`, so a picture change reaches shoppers within the list cache time described below.

### Announcement bar

The scrolling bar above the storefront nav (docs/announcement-bar-spec.md). `shared/announcements.ts` holds `defaultAnnouncements` and `ANNOUNCEMENT_LIMITS` (8 messages, 90 characters each).

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/announcements` | Public. 200 `{"data":{"messages":[...]}}` with `Cache-Control: public, max-age=60`. The saved list, or `defaultAnnouncements` when nothing is saved or there is no database (preview mode). |
| `GET /api/v1/admin/announcements` | Admin only, `no-store`. 200 `{"data":{"messages":[...],"version":n,"updatedAt":"ISO"\|null}}`. `version` 0 with `updatedAt` null means never saved, and `messages` are the defaults. 401 and 403 as for other admin reads. |
| `PUT /api/v1/admin/announcements` with `{"messages":[...],"version":n}` (JSON, at most 4 KB) | Admin only, with the same guards as offer writes. 200 with the admin GET shape and `version` n+1. 400 `INVALID_INPUT` for anything outside 1 to 8 messages, each a string that is 1 to 90 code points after trimming, with no control characters or line breaks (U+2028 and U+2029 included) and no lone surrogates, or a `version` that is not an integer from 0 to 2147483646; nothing changes. The saved messages are the trimmed text. 413 `INVALID_INPUT` for a body over 4 KB, 415 `INVALID_INPUT` for a compressed body. 409 `ANNOUNCEMENTS_CHANGED` when `version` is not the saved one; reload and try again. 401, 403 and 429 as for other admin writes. Each save records one audit event. |

### Delivery charges by distance

Specified in docs/delivery-charges-spec.md; these routes replace the test zones on the real checkout (the legacy SQLite test checkout keeps its private test zones). Zones come from the PIN's longest matching prefix. Charges and days come only from the `DeliveryZone` table, set by admins. Every zone starts closed.

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/pincodes/:pincode` | Public, `no-store`. 200 `{"data":{"pincode","serviceable","zone","zoneName","chargePaise","minDays","maxDays","slots":"timed"\|"dispatch","earliestDate"}}`. With no zone or a closed zone: `serviceable:false`, `reason` `NO_ZONE` or `ZONE_CLOSED`, charge, days and `earliestDate` null, and the checkout asks the shopper to call the shop. `leadDays` is removed (no reader). 400 `INVALID_PINCODE`. |
| `GET /api/v1/delivery/slots?pincode&date` | Public, `no-store`. `local`: the morning and afternoon slots, as today. Other zones: one `{id:"dispatch",date,expectedFrom,expectedTo}`. A closed zone gives an empty list. 400 `INVALID_PINCODE` and `INVALID_DATE`, as today. |
| `POST /api/v1/orders` | `slotId` adds `dispatch`. The charge comes from the zone read in the order transaction. 409 `DELIVERY_UNAVAILABLE` for no zone or a closed zone, 409 `SLOT_UNAVAILABLE` for a slot that doesn't fit the zone. The response adds `deliveryZone` and `expectedFrom`/`expectedTo` (null for `local` and older orders). The browser never sends a charge or total; one sent is 400 under the strict schema. |
| `GET /api/v1/admin/orders` | Each order adds `deliveryZone`, `deliveryZoneName` and `expectedFrom`/`expectedTo`, from the snapshot taken when the order was placed (null for older orders, and the window null for `local`). |
| `GET /api/v1/admin/delivery-zones` | Admin only, `no-store`. 200 `{"data":[{"id","name","chargePaise","minDays","maxDays","open","version","updatedAt"}]}` with five rows, in band order. |
| `PATCH /api/v1/admin/delivery-zones/:id` with `{"chargePaise","minDays","maxDays","version"}` (JSON, at most 1 KB) | Admin only, with the same guards as offer writes. 200 with the row and `version` n+1, plus one audit row "Delivery zone changed" naming the zone id. `chargePaise` null closes the zone; otherwise an integer 0–500000. Days are integers, 0 ≤ min ≤ max ≤ 30, and null for `local`. 400 `INVALID_INPUT`, 404 `NOT_FOUND`, 409 `VERSION_CONFLICT`, 409 `ZONE_INCOMPLETE` (opening a non-local zone without days). |

### Which sweets are missing

409 `STOCK_UNAVAILABLE` from `POST /api/v1/orders` keeps its status, code and message, and adds to `error`:

- `items`: `[{"sku":"KS-3-1kg","leftGrams":500}]`, every requested sweet line the shop can't give, in the request's order. `leftGrams` is the whole grams of that product still free for this order after all open holds, never below 0, so two weights of one product show the same number. It is 0 when the sweet, its weight or its category is not for sale.
- `heldByOrder`: the id of the same customer's newest open unpaid order that holds one of those sweets. Absent otherwise. Nothing is said about other customers' orders.

### Coupon codes

Specified in docs/coupon-codes-spec.md (R17). An order takes at most one code: a whole percent, 1–90, off the sweets subtotal only. Delivery is never discounted. The server reads the code inside the order transaction and keeps its own copy on the order, so later changes to the code never reach placed orders.

| Route | Statuses and codes |
| --- | --- |
| `POST /api/v1/orders` | Takes an optional `couponCode`: 3–20 letters or digits in any case, stored in capitals. The code is part of the idempotency hash; an order without one keeps the hash it had before coupons. The coupon row is read `FOR SHARE` in the order transaction. An unknown, turned-off or deleted code, or a discount that would leave less than ₹1 of sweets, gets 409 `COUPON_INVALID` "This coupon code doesn't work for this order." with the same body, and writes no order, hold or payment row. Per customer, 10 failed orders that carry a code are allowed in 15 minutes (any failure counts; orders without a code never count); the 11th gets 429 `COUPON_TRIES` "Too many tries. Please wait a few minutes.". The response adds `discountPaise` and `coupon` (`{"code","percentOff"}` or null). `totalPaise` is subtotal − discount + delivery, and the Razorpay attempt asks for that total. |
| `GET /api/v1/orders`, `GET /api/v1/orders/:id` | Each order adds `discountPaise` (0 for older orders) and `coupon`. |
| `GET /api/v1/admin/orders` | Each order's `quote` adds `discountPaise` and `coupon`. |
| `GET /api/v1/admin/delivery-quotes` | Each waiting order adds `discountPaise` and `coupon`. A delivery quote's total is the sweets after the order's own discount, plus the charge; the payment link and the WhatsApp quote message use the same amounts. |
| `GET /api/v1/admin/coupons` | Admin only, `no-store`. 200 `{"data":[{"code","percentOff","active","version","updatedAt"}]}`, sorted by code. `updatedBy` is never returned. |
| `POST /api/v1/admin/coupons` with `{"code","percentOff"}` (strict JSON, at most 1 KB) | Admin only, with the same guards as other admin writes and the admin checked again before the write. 201 with the coupon at version 1, its code in capitals. 400/413/415 `INVALID_INPUT`; 409 `COUPON_EXISTS` (also for the same code in another case); 409 `COUPON_LIMIT` at 100 codes. One audit row "Coupon added" naming the code and percent. |
| `PATCH /api/v1/admin/coupons/:code` with `{"percentOff"?,"active"?,"version"}` | At least one of the first two. 200 with the coupon at version n+1; 400 `INVALID_INPUT`; 404 `NOT_FOUND`; 409 `VERSION_CONFLICT`. One audit row "Coupon changed" with the new percent and on or off. |
| `DELETE /api/v1/admin/coupons/:code` | A real delete, since orders keep their own copy. 204; 400 `INVALID_INPUT`; 404 `NOT_FOUND`. One audit row "Coupon deleted". |
| `POST /api/v1/admin/refunds` | Unchanged: the cap is the total paid, which is after the discount. |

#### Codes for people

Specified in docs/cancel-and-code-owners-spec.md, part 2; the types are in `shared/codeGift.ts`. A code with an `owner` is a normal coupon that also earns that person a share. Shares are always counted from the orders and never stored: an order counts when it is paid and not cancelled, on the sweets after the discount less what was sent back. It is "waiting" until the parcel is sent, then "earned". Archiving an order does not change them.

"Store owner" below: any other admin gets 403 `OWNER_REQUIRED`. The list, normal coupons, on/off, `percentOff` and delete stay for every admin.

| Route | Statuses and codes |
| --- | --- |
| `GET /api/v1/gift/:code` | Public, `no-store`, 60 requests per visitor in 15 minutes. 200 `{"data":{"percentOff"}}` for a person's code that is on. Any other code gets the same 404 `NOT_FOUND`. Never a name or a share. |
| `POST /api/v1/orders` | A person's code works as any coupon, on every order. Customer answers never show the person or the share. |
| `GET /api/v1/admin/coupons` | Each coupon adds `owner`: null, or `{"name","phone","email","percent","hasBank","accountEnd","orders","sweetsPaise","earnedPaise","waitingPaise","paidPaise","toPayPaise","paidThisTaxYearPaise","lastPayout","emailVerifiedAt"}`. `emailVerifiedAt` is when the person first signed in on /my-code with this Gmail, or null. `lastPayout` is the newest payment that is not taken back, for the store owner only (null for other admins). `accountEnd` is the last 4 digits of the bank account, or null. `toPayPaise` is below zero when an order was cancelled or refunded after its share was paid. |
| `POST /api/v1/admin/coupons` with `{"code","percentOff","owner"?:{"name","phone","email","percent","bank"?}}` | Store owner when `owner` is sent. `phone` is `+91` and 10 digits, `percent` (the share) 1–30, `email` a Gmail address (`name@gmail.com`), stored in small letters; anything else is 400. `bank` is `{"holder","account","ifsc","upi"}`, all four keys, null where empty: holder, account (9–18 digits) and ifsc together, or a upi (`name@bank`), or both. Small letters in `ifsc` are stored as capitals. |
| `PATCH /api/v1/admin/coupons/:code` | Also takes `owner` in the same shape (store owner), for a person's code only; on a normal coupon 400. Without `email` or `bank` the stored ones stay; `null` removes them. Without an address nothing can be paid. A new address must be confirmed again by a sign-in on /my-code; the old one sees nothing at once. A change or removal has its own audit row, without the address. An older address that is no Gmail stays while `email` is left out. Placed orders keep their percent and share. |
| `GET /api/v1/admin/coupons/:code/bank` | Store owner. `{"holder","account","ifsc","upi","changedAt"}` in full, all null when nothing is saved. `changedAt` is when the details last changed. Every look writes the audit entry "Bank details viewed". 404 for a normal coupon. The only answer with the full details. |
| `DELETE /api/v1/admin/coupons/:code` | 409 `COUPON_IN_USE` for a person's code with an order or a payment: turn it off instead. |
| `GET /api/v1/admin/coupons/:code/statement?month=2026-12` | `{"code","month","orders":[{"number","day","state","sweetsPaise","sharePaise","flags"}],"payouts":[{"id","amountPaise","paidAt","voidedAt","verifiedAt"}]}`. `day` is the day in India the parcel was sent, or paid while it is not sent; `state` is `sent`, `waiting` or `cancelled`. The newest 100 payments, whatever the month; only the store owner gets their real `id`, other admins get 1, 2, 3. 404 for a normal coupon. |
| `POST /api/v1/admin/coupons/:code/payouts` with `{"amountPaise"}` | Store owner. Notes a payment made by hand; it moves no money. 201 with the payment. 409 `EMAIL_NOT_VERIFIED` until the person signed in once with this Gmail; 409 `PAYOUT_CHANGED` unless the amount is exactly `toPayPaise`. |
| `DELETE /api/v1/admin/coupons/:code/payouts/:id` | Store owner. Takes back a wrong entry: 200 with `voidedAt` set. The row stays, and a repeat changes nothing. 409 `PAYOUT_VERIFIED` once the person confirmed it. |
| `GET /api/v1/receipt` | For the page /my-code. The customer session alone decides what it shows; an admin session doesn't count. 200 `{"name","codes":[{"code","percentOff","percent","active","verifiedAt","payouts":[{"id","amountPaise","paidAt","verifiedAt"}]}]}` with every code whose address saved now is the verified Gmail of the visitor's Google account; dots, capitals and +tags don't matter. No such code: 200 with `name` null and `codes` []. `name` is the first word of the person's name. `verifiedAt` is when this Gmail was confirmed, or null. `payouts` are the newest 12 that are not taken back, newest first. 401 `SIGN_IN_REQUIRED`; 503 when Google can't be asked. `no-store`. 30 calls per 15 minutes per visitor for the three routes together, counted before the sign-in. It writes nothing. |
| `POST /api/v1/receipt/verify` with `{}` | The page sends it by itself after the sign-in. Confirms the address of every code of the signed-in Gmail that is not confirmed yet, one audit row per code, and answers with the fresh data of `GET /api/v1/receipt`; a second time writes nothing. Needs the customer session with `X-SKS-Auth: 1` and `X-CSRF-Token`. 401 and 503 as above; 403 `CSRF_DENIED`. |
| `POST /api/v1/receipt/confirm` with `{"id"}` | "Yes, I got the money": `id` is a payment's id. Same session and headers; JSON only. Sets `verifiedAt` once and answers with the fresh data of `GET /api/v1/receipt`; a second time writes nothing. Unknown, malformed or taken back: one and the same 404. 403 `CSRF_DENIED`; 403 `OTHER_GMAIL` when the code belongs to another Gmail; 409 `EMAIL_NOT_VERIFIED` while the address saved now isn't confirmed; 401 and 503 as above, with nothing saved. |
| `GET /api/v1/admin/orders`, `GET /api/v1/admin/orders/:id` | Each order adds `couponShare`: null, or `{"name","percent","sweetsPaise","sharePaise","flags"}` on a paid order with a person's code. `flags` can hold `OWNER` (the person's own number; the share is 0), and `SAME_ADDRESS` (an address the person ordered to with that number). The same customer ordering again has no flag. |

### Offers in the order route

Specified in docs/offer-checkout-spec.md (R19). It ships dark with the PostgreSQL checkout. A published, unarchived offer with a price is ordered as `OFFER-<SpecialOffer.id>` and priced on the server from its row. It holds no stock, and a coupon never discounts it.

| Route | Statuses and codes |
| --- | --- |
| `POST /api/v1/orders` | `items[].sku` also takes `OFFER-<id>` (`^OFFER-[1-9]\d{0,9}$`), 1–10 boxes per offer line; sweets lines stay 1–100 and the order 1–30 unique lines. Any other item field, a price, title or total is 400 `INVALID_INPUT`. Each offer row is read `FOR SHARE` in id order in the order transaction. An offer that is archived, unpublished, without a price, unknown or past 2147483647 gets 409 `OFFER_UNAVAILABLE` "This offer is no longer available. Please remove it from your bag." and writes no order, hold or payment row. A coupon takes its percent off the sweets only: `discountPaise` is the percent of (subtotal − offer boxes), and an order of offer boxes alone with a code gets 409 `COUPON_INVALID`. `subtotalPaise` includes the boxes, and `totalPaise` is still subtotal − discount + delivery. Offer SKUs are part of the idempotency hash; earlier orders keep theirs. |
| `GET /api/v1/orders`, `GET /api/v1/orders/:id` | `items` lists offer lines after the sweets as `{"sku":"OFFER-<id>","productName":<title at order time>,"weightGrams":null,"quantity","unitPricePaise","lineTotalPaise"}`. `weightGrams` is null only for offers. A later edit or archive of the offer never changes these. |
| `GET /api/v1/admin/orders`, `GET /api/v1/admin/orders/:id` | `quote.lines` adds offer lines after the sweets: `{"sku":"OFFER-<id>","name","weight":"Offer box","quantity","totalPaise"}`. |
| `GET /api/v1/admin/delivery-quotes` | `items` adds offer lines after the sweets: `{"name","weight":null,"quantity"}`. A quote's total keeps the coupon off the boxes. A quote for an order of offer boxes alone has no stock to recheck. |
| Payments, webhook, refunds | Unchanged. The Razorpay order and each payment link ask for the server's `totalPaise`. A capture of an order of offer boxes alone is `CAPTURED` with no stock change; a mixed order still rechecks and takes the sweets' stock. |

### Order stages, payment failures and the customer cancel (contract C)

Source: docs/order-status-spec.md. The types, the stage list in precedence order and the labels are in `shared/orderStages.ts`. The existing `status` field and everything that uses it stay as they are. The fields below are added; one field is removed.

**`stage`** is a new read-only field on every order read: `GET /api/v1/orders`, `GET /api/v1/orders/:id`, `GET /api/v1/admin/orders` and `GET /api/v1/admin/orders/:id`. The server derives it from stored data and its own clock at the time of the read. No body, query or client state sets it, and reads never call Razorpay.

| `stage` | When |
| --- | --- |
| `sent` | paid, marked as sent and not cancelled |
| `confirmed` | paid, not sent and not cancelled |
| `review` | payment review, including a capture that arrived after the order was cancelled or timed out |
| `processing` | unpaid, but a verified callback signature or a signed webhook reported a payment that is not recorded as captured yet |
| `cancelled` | the customer cancelled an unpaid order, a quote order was cancelled, or an admin cancelled a paid order, sent or not |
| `timed_out` | unpaid and the payment window passed: a direct order after its 15-minute hold, a quote order after its deadline or link |
| `awaiting_quote` | quote order, the shop has not set the delivery charge |
| `pending` | unpaid and the payment window is still open |

When more than one row fits, the first in the table wins. Legacy captured orders in the local workspace map their stored status the same way.

**Customer order reads** also gain:
- `lastPayment`: `"failed"` or `null`. It is `"failed"` only while the stage is `pending` and the newest payment attempt has a recorded failure, with no later attempt or capture. It never changes the stage.
- `afterClose`: `true` only with stage `review` when the payment arrived after the order was cancelled or timed out (the page adds "The shop will refund it"); otherwise `false`.
- `cancelledAt`: the time of the cancel, whoever cancelled, else `null`. It is `null` for quote orders cancelled before that time was stored.
- `money`: `null`, or `{paidPaise, refundPaise, keptPaise, refundState}` on a paid order that is cancelled or got money back. `refundPaise` is the total that goes back and `keptPaise` what the shop keeps; `keptPaise` is `null` while the order goes on. `refundState` is `done` when all of `refundPaise` has gone back, else `on_its_way`, also when a refund failed and the shop has to send it again.
- `mode` is removed (it was always `"test"`).
- Customer reads never carry the account uid or the account email. Another customer's order, or a missing one, answers 404 `ORDER_NOT_FOUND`.

**Admin order reads** also gain:
- `stage` and `lastPayment`, as above.
- `account`: `{uid, name, email}` from the customer account, next to the existing delivery contact.
- `paidAt` and `sentAt`: ISO times or `null`. `sentAt` equals `dispatch.at`.
- `cancel`: `{at, reason, refundPaise, keptPaise, missingPaise}` or `null`. The first two amounts are as in `money`; `missingPaise` above 0 means a refund failed and that part has not been sent again. All three are `null` on an unpaid order. `reason` is `customer`, `not_deliverable` or `customer_asked`. `at` is `null` for quote orders cancelled before this change.
- `refunds`: `[{id, amountPaise, state, createdAt}]`, the refunds of the order's own payment, oldest first, the failed ones included.
- The existing `orderStatus` text stays for now; new screens use `stage`.

`GET /api/v1/admin/orders` accepts `stage`, one of the eight values. The filter runs on the server before paging, so pages stay full and the cursor stays right. Any other value answers 400 `INVALID_QUERY`. The existing `state`, `q`, `from`, `to`, `archived` and `cursor` stay and combine with it. `q` also finds an order by its order number, the first 8 characters of its id, in either case. Admin reads stay `no-store` and admin only. There is no export and no stage edit.

**`POST /api/v1/orders/:id/cancel`** (existing route, now also for direct orders). No body. Signed-in customer, own order, with the same origin and CSRF checks and the per-customer write limit as the other customer writes.
- A direct order cancels only while its stage is `pending`, checked again under the order's row lock. It stores the cancel time and reason `customer` and releases the stock hold at once.
- Success: 200 `{data:{orderId, status:"CANCELLED", stage:"cancelled"}}`. A repeat after the customer's own cancel answers the same 200.
- Refusals: 400 `INVALID_INPUT` for a malformed id; 404 `ORDER_NOT_FOUND` for a missing order or another customer's; 409 `ORDER_NOT_CANCELLABLE` for a direct order in any other stage (`processing`, `review`, `confirmed`, `sent`, `timed_out`); 429 `RATE_LIMITED`.
- Quote orders keep their shipped rules and codes: cancellable while awaiting the charge or the payment link, with `QUOTE_NOT_ALLOWED`, `ALREADY_PAID` (409) and `PAYMENT_LINK_UNAVAILABLE` (503). A repeat after the customer's own cancel answers the same 200 here too (today it answers 409 `QUOTE_NOT_ALLOWED`).
- After a cancel, `POST /api/v1/payments/attempts` for that order answers 409 `ORDER_CANCELLED`. A capture that still arrives goes to payment review (stage `review`) and the refund path; the order is never confirmed.
- With checkout off, the payment and cancel routes are not mounted, and order and payment writes are refused whatever the storefront build says.

**`payment.failed`** on `POST /api/v1/webhooks/razorpay`: the same raw-body signature check (400 `INVALID_SIGNATURE` when it fails) and the same event-id dedupe as captures. A signed event answers 204. It records a failure time and an internal reason code (mapped from Razorpay's reason; unknown reasons become `other`) on the attempt whose Razorpay order id matches. An unknown order id writes nothing. The code appears in no read, and no description, bank text, method, card, UPI handle, phone or email is stored. It never changes the payment state, a cancel or the expiry. The webhook keeps no rate limit of its own.

### Customer data deletion

Specified in docs/customer-data-deletion-spec.md (rev 2.1). All four routes sit under the admin mount: Super Admin session, the same-origin `X-SKS-Auth` header and CSRF token on POSTs, `no-store`, and the admin checked again before any read or write of customer data. Each also needs a sign-in in the last 5 minutes, otherwise 403 `REAUTH_REQUIRED`. Limits count per admin uid, not per IP: 10 previews or list reads, and 5 erasures or retries, per 15 minutes (429 `RATE_LIMITED`). The identifier only travels in a POST body. No answer, log line, audit row or stored row holds it, a hash of it, or a full contact detail.

| Route | Statuses and codes |
| --- | --- |
| `POST /api/v1/admin/customer-erasures/preview` with `{"identifier"}` (strict JSON, at most 1 KB) | The identifier is one email or one Indian mobile number (10 digits, optional +91 or 0). Gmail and googlemail fold dots and `+tags`; other domains are only lower-cased. Anything else, or a body over 1 KB, is 400 `INVALID_INPUT` before any lookup. 200 `{"data":{"customers","enquiries","giftOrders","erase","keep","erasuresLeftToday","previewHash"}}`. A customer is `{"ref","maskedEmail","maskedPhone","createdAt","orders","openOrders","largeOrders","addresses","signIn":"phone"\|"google"\|"other","blocked"}`. An enquiry is `{"id","createdAt","maskedEmail","maskedPhone","source","blocked"}`. A gift order (another customer's order delivered to this contact) is `{"id","orderNumber","createdAt","maskedPhone","open","large","adminNote","blocked"}`. Masks: the first two characters of the mailbox, and `******` plus the last four digits. `erase` and `keep` are plain lines for the whole match, and the page recomputes them from the counts as boxes change. One audit row `CUSTOMER_ERASURE_PREVIEWED` with counts only. |
| `POST /api/v1/admin/customer-erasures` with `{"identifier","previewHash","customerRefs","enquiryIds","orderIds","confirm"}` and an `Idempotency-Key` UUID header (strict JSON, at most 4 KB) | Erases exactly the ticked items that the server matched itself. 400 `INVALID_INPUT` (missing or non-UUID key, unknown field, a list that is not UUIDs, has duplicates or holds more than 20, or a body over 4 KB). 400 `CONFIRMATION_REQUIRED` when `confirm` is not `DELETE`. 400 `NOTHING_SELECTED` when all three lists are empty. 409 `IDEMPOTENCY_CONFLICT` (same key, another body), `PREVIEW_CHANGED` (the matches changed since the preview), `SELECTION_INVALID` (an id the server did not match), or the ticked item's own `OPEN_ORDER`, `PAYMENT_IN_REVIEW` or `ADMIN_ACCOUNT`. 429 `ERASURE_DAILY_LIMIT` "10 erasures in the last 24 hours. Try again later." (shop-wide, counted under the shop-wide lock). 200 `{"data":{"ref","customers","enquiries","orders","followUp":"done"\|"pending"}}`. A replay with the same key and body answers the stored counts and the current follow-up. A database error before the commit changes nothing (503 or 500); after the commit it never answers 5xx. It waits at most 10 s for the follow-up, then answers `pending` and the sweep finishes it. One audit row `CUSTOMER_DATA_ERASED` with counts only. |
| `GET /api/v1/admin/customer-erasures` | 200 `{"data":[{"id","createdAt","admin","customers","enquiries","orders","followUpState":"PENDING"\|"DONE"\|"FAILED"}]}`, newest first, at most 1,000 rows. `admin` is the administrator's display name, else "Store owner" for the owner and "Super Admin" for anyone else, or "Former administrator" when the account is gone. It is never an email or a uid. |
| `POST /api/v1/admin/customer-erasures/:id/retry` (no body; any body at most 1 KB) | Runs the follow-up once now, waiting at most 10 s for it. 200 `{"data":{"followUp":"done"\|"pending"}}`, a no-op answering `done` when it is already DONE. 404 `NOT_FOUND` for an unknown or malformed id. |

- `blocked` on every item is `null`, `{"code":"ADMIN_ACCOUNT"}` (on every item of the match), or `{"code":"OPEN_ORDER"\|"PAYMENT_IN_REVIEW","orders":[<order numbers>]}`. An order number is the first 8 characters of the order id in capitals. The page shows an unknown code as "can't be erased now".
- `OPEN_ORDER`: an order awaiting its delivery charge, an unpaid order still held (no quote, or a live quote), or a paid order not yet sent and not cancelled. `PAYMENT_IN_REVIEW`: `PAYMENT_REVIEW`, a refund `UNCONFIRMED` or `PENDING`, a cancelled order whose refund failed and was not sent again, an `UNVERIFIED` capture, or an extra capture (`DUPLICATE_CAPTURE`, `QUOTE_SUPERSEDED`, `MULTIPLE_CAPTURES`) whose amount minus its non-failed refunds is above 0. An `APPLIED` capture and a fully refunded extra capture block nothing.
- `POST /api/v1/auth/session`: a customer sign-in for a uid whose erasure follow-up is not done is 401 `IDENTITY_REJECTED`, and an old session of an erased customer is 401 `SIGN_IN_REQUIRED`.
- Startup: until the erasure ledger and the database agree, every `/api` route answers 503 `STARTING` with `Retry-After: 5`, and `/health/ready` answers 503.
- A WhatsApp row's `lastError` can now be `ERASED`.

### Write routes and their limits

Every form and write route has per-client limits on top of the shared `/api` limit, kept in the shared store so they hold across restarts and processes. Signed-in limits count per account, after the session, origin and CSRF checks; a request refused by those checks is not counted. `customer-writes` allows 30 writes per customer, `admin-writes` 120 per administrator and `admin-uploads` 20 uploads per administrator, each per 15 minutes. The enquiry limits count only sends that passed validation and the security check, so a failed attempt never uses up someone else's allowance. Over a limit the route answers 429 `RATE_LIMITED` in the standard error shape with `Retry-After`; if the limit store is unavailable the write is refused with 503. Bodies over the listed size are refused before they are read. `server/formsHardening.test.mjs` lists every write route of the production app and fails when one appears without these protections.

| Route | Guard | Body limit | Rate limits |
| --- | --- | --- | --- |
| POST /api/v1/auth/session | origin | 16 KB | sign-in (10 refusals per network, 15 min) |
| POST /api/v1/auth/logout | origin | none | logout (30 per client, 15 min) |
| POST /api/v1/auth/session/revoke | session, origin, CSRF | none | session-revoke (5 per account, 15 min) |
| PUT /api/v1/auth/checkout-profile | customer | 4 KB | customer-writes |
| POST /api/v1/inquiries | origin, captcha, Idempotency-Key | 8 KB | inquiries (10 per client, 5 min), inquiry-email and inquiry-phone (5 each per hour) |
| POST /api/v1/orders | customer, Idempotency-Key | 8 KB | customer-writes, coupons |
| POST /api/v1/orders/:id/cancel | customer | none | customer-writes |
| POST /api/v1/payments/attempts | customer | 4 KB | customer-writes |
| POST /api/v1/payments/verify | customer | 4 KB | customer-writes |
| POST /api/v1/webhooks/razorpay | provider signature | 64 KB | none of its own (provider retries) |
| POST, PATCH /api/v1/admin/products, /products/:id | admin | 27 MB | admin-writes, admin-uploads |
| POST, PATCH /api/v1/admin/offers, /offers/:id | admin | 27 MB | admin-writes, admin-uploads |
| PUT /api/v1/admin/categories/:slug/image | admin | 3 MB | admin-writes, admin-uploads |
| POST /api/v1/admin/customer-erasures, /:id/retry | admin | 4 KB, 1 KB | admin-writes, erasure-writes |
| POST /api/v1/admin/customer-erasures/preview | admin | 1 KB | admin-writes, erasure-reads |
| PATCH, POST /api/v1/admin/inquiries/:id, /inquiries | admin | 8 KB | admin-writes |
| PATCH /api/v1/admin/orders/:id, PUT /announcements, POST /refunds | admin | 4 KB | admin-writes |
| Other admin writes: categories, coupons, delivery zones, delivery quotes and dispatch, inventory, administrators | admin | 1 KB or none | admin-writes |
| Admin deletes, restores, refund and quote checks, payment reconcile | admin | none | admin-writes |

### Media and checkout flow

Storefront images and videos bundled in `public/brand`, `public/products` and `public/Video` can be served by the storefront host or a separate HTTPS CDN. Upload those directories to the CDN under their current case-sensitive paths, then set `VITE_MEDIA_ORIGIN` when building the storefront. Put the catalog API on persistent storage. Admin-uploaded WebP images are served by the API with immutable cache headers and can be cached by its production reverse proxy. Existing HTTPS product image URLs work directly. A dedicated CDN origin has yet to be provisioned.

Checkout validates delivery and prices before creating an attempt. A verified capture takes the customer to `/payment/status?reference=…`. The status page rechecks ownership and capture with the server. Admin `GET /api/v1/admin/orders` lists the latest 100 verified test purchases and their saved line snapshots. Earlier verified payments can appear without line details. Pending attempts are excluded.

In the SQLite preview, authenticated `DELETE /api/v1/admin/orders/:id` and `DELETE /api/v1/admin/inquiries/:id` archive one record. Collection DELETE on the same paths without an ID archives every eligible record, including entries beyond the first 100 and enquiries hidden by a status filter. Sends require `X-Admin-Request: 1`; collection DELETE also requires `X-Admin-Confirm: archive-all`. Both return `{data:{archived:number}}`. Archive entries record the admin and timestamp. Original payment and enquiry records are retained, and customer payment status remains accessible to the authorized customer.

### Enquiry forms and the WhatsApp request received message

`POST /api/v1/inquiries` keeps its origin, captcha, size and rate limits. Forms may send `type`: `contact`, `grievance`, `bulk` or `festival`. The contact form sends name, phone (required) and message, and may leave out the email; the server stores the subject `Message to the shop` and an empty email, and the email limits skip it. Other forms keep name, email, subject and message. Every form may send `whatsappOptIn: boolean` (default false); a ticked form needs a +91 mobile, otherwise `422 WHATSAPP_INDIA_ONLY`. The 201/200 response is `{data: {reference, whatsappQueued}}`. When WhatsApp is on, an opted-in enquiry queues one `sks_request_received` message (`WHATSAPP_REQUEST_TEMPLATE`; text header, body only: the fixed word "there", the reference, and the topic: Message to the shop, Concern, Bulk order or Festival preorder). No typed text is sent. At most one goes to a phone in 24 hours and 50 a day in all; past that the enquiry is still stored with `whatsappQueued: false`. It has its own outbox table with the order messages' retries; erasing the enquiry deletes the row.

### A WhatsApp number is proved once

A number proved with a code needs no second code (owner, 30 December). A signed-in customer's numbers belong to the account and count at checkout and on the forms. A visitor's numbers belong to the device: when a form with a freshly proved number is accepted, its answer sets the cookie `__Host-sks_wa_device` (random, httpOnly, Secure, SameSite=Lax, 180 days). A new number, another customer or another device needs its own code. A number is kept for 180 days from the right code, and using it does not renew that; at most 20 per customer or device, in Redis and only as hashes; when Redis loses it, the code is simply asked again. Deleting a customer's data removes the account's numbers and those of the device behind each deleted enquiry.

### WhatsApp code on the enquiry forms

The public forms check a WhatsApp number with the same codes as checkout, without a sign-in. `GET /api/v1/inquiries/captcha` returns `{data: {siteKey, whatsapp}}`; `whatsapp: false` means the forms hide the WhatsApp tick. Both routes take the same `X-Inquiry-Request: 1` header and origin checks as `POST /api/v1/inquiries`; with WhatsApp off they answer `409 WHATSAPP_OFF`.

- `POST /api/v1/inquiries/whatsapp/known` `{phone}` (no security check; at most 120 an hour per address) → `200 {"data": {"verified": true|false}}`, only for the caller's own account or device. It sends nothing. The page shows the number as verified on `true` and offers the code otherwise, also after an error.
- `POST /api/v1/inquiries/whatsapp/start` `{phone}` with `X-Captcha-Token` → `200 {"data": {"status": "verified"}}` for a known number: nothing is sent and only the per-address limit counts, else `202 {"data": {"status": "sent", "verificationId", "resendInSeconds": 60}}`. The security check passes before any code is sent. `verificationId` is 43 URL-safe characters (32 random bytes) and names this code. The phone rules, the 5-minute code, the 5 tries and the error codes are those of the checkout check. The per-address and per-phone limits are counted together with checkout; the forms have their own daily total, 30 codes, apart from checkout's, and at most 5 a day go to one number. A refused code counts towards no limit.
- `POST /api/v1/inquiries/whatsapp/check` `{verificationId, phone, code}` (no security check; at most 30 checks an hour per address) → `200 {"data": {"verified": true}}`, and the code is used up. A signed-in customer's number is known from now on; a visitor's once the form is accepted. An unknown or expired id is `410 CODE_EXPIRED`.
- `POST /api/v1/inquiries` takes an optional `whatsappVerification` (the `verificationId`). With WhatsApp on, `whatsappOptIn: true` needs a known number, or a `whatsappVerification` that proved exactly this phone in the last 30 minutes (for browsers that keep no cookie), else `409 WHATSAPP_NOT_VERIFIED`. A proof serves one enquiry: a retry with the same `Idempotency-Key` still passes, any other enquiry is refused. The proof is never stored with the enquiry.
- A `verificationId` never counts at checkout.

### WhatsApp number check before an order

Signed-in customers only, with the customer session, CSRF and origin checks of the other customer writes. Only +91 mobiles (`422 WHATSAPP_INDIA_ONLY`); another shape is `422 INVALID_PHONE`; `409 WHATSAPP_OFF` when WhatsApp is off.

- `POST /api/v1/whatsapp/verify/known` `{phone}` → `200 {"data": {"verified": true|false}}`: whether this customer already proved this number. It sends nothing.
- `POST /api/v1/whatsapp/verify/start` `{phone}` with `X-Captcha-Token` (the forms' security check; `403 CAPTCHA_REQUIRED`, `503 CAPTCHA_UNAVAILABLE`) → `200 {"data": {"status": "verified"}}` for a known number: nothing is sent and only the per-address limit counts, else `202 {"data": {"status": "sent", "resendInSeconds": 60}}`. A new 6-digit code (`crypto.randomInt`) replaces the previous one; Redis keeps only an HMAC bound to the session and the phone, for 5 minutes (the message says 3). It is sent at once with `WHATSAPP_OTP_TEMPLATE` (default `sks_otp_for_whatsapp_confirmation`): body `[code]` and the copy-code URL button with `[code]`. The answer is the same whether or not the number is on WhatsApp; other provider errors are `503 WHATSAPP_SEND_FAILED`. Caps give `429 TOO_MANY_CODES` with `error.details.retryAfterSeconds`: 5 in 2 minutes per session (`WHATSAPP_OTP_PER_SESSION`), 3 in 2 minutes per phone (`WHATSAPP_OTP_PER_PHONE`), 10 a day per phone (with the forms), 10 a day per customer account, 170 a day for all checkouts (`WHATSAPP_OTP_PER_DAY`; the forms count apart), and `429 RATE_LIMITED` after 40 a day from one address; the per-address limiter (`WHATSAPP_OTP_PER_IP_HOUR`, default 10) answers `429 RATE_LIMITED`.
- `POST /api/v1/whatsapp/verify/check` `{phone, code}` → `200 {"data": {"verified": true}}`, and the code is used up. A wrong code, or the code for another phone, is `422 WRONG_CODE` with `error.details.triesLeft`; the fifth wrong try removes the code with `429 TOO_MANY_ATTEMPTS`; no code (expired, used, replaced or another session's) is `410 CODE_EXPIRED`. The comparison is constant-time, and the try count is atomic.
- A right code makes the number known for this customer. With WhatsApp on, every new order is refused with `409 WHATSAPP_NOT_VERIFIED` unless its `contact` is a known number of this customer, read inside the order transaction (owner, 30 December). The message tick, a coupon or a gift makes no difference, and the tick stays a free choice. A gift also needs `receiverContact`, else `409 RECEIVER_PHONE_REQUIRED`; no code or message goes to it. A retry of an existing order still returns it. With WhatsApp off nothing is checked.
- When a code can't be sent (`429` or `5xx`), the page shows the shop's phone number; the order stays refused.
- The server stores `whatsappChecked: true` in such an order's `deliveryAddress`; a client that sends it gets `400`. The admin order view returns `quote.customer.receiverContact` and `quote.customer.whatsappChecked`, and the order search also finds the receiver's number.
- `GET /api/v1/admin/orders` adds `whatsappCodes: {"today", "limit"}` next to `data` and `nextCursor` while WhatsApp is on: how many checkout codes were counted in the current 24 hours, which start with the first code, and `WHATSAPP_OTP_PER_DAY`. A code that the provider refused counts too; form codes don't. The field is left out when WhatsApp is off or the count isn't available within half a second.

On staging (`CHECKOUT_MODE=staging`), or whenever `WHATSAPP_ALLOWED_TO` is set, every WhatsApp message (order, admin, enquiry and code) goes only to the numbers in `WHATSAPP_ALLOWED_TO` (up to 20, comma-separated, digits with country code, a leading "+" allowed; compared by digits). An empty list or any bad entry sends nothing and logs a code. A production run without the variable has no list. Logs carry codes only, never a phone number or a code.

### Admin WhatsApp messages

`POST /api/v1/admin/orders/:orderId/whatsapp` with exactly `{"message": "order_confirmed" | "order_cancelled" | "delivery_charge"}` queues one template message through the WhatsApp outbox and its retries. It uses the admin session, CSRF, origin and rate limits of the other admin writes, and writes the audit event `WhatsApp message queued`. The server builds every parameter from the stored order when it sends: `order_confirmed` uses the automatic confirmation's parameters and row, so it is never sent twice; `order_cancelled` is name, order id and the total that goes back; `delivery_charge` is name, order id, courier rupees, online payment fee and total, with the courier link in a Pay now URL button (base `https://rzp.io/`; a link off that base is `NOT_ALLOWED_NOW`). Success is `202 {"status": "queued"}`. Any other body is `422 INVALID_MESSAGE`; an unknown order is `404 NOT_FOUND`; the `409` codes are `WHATSAPP_OFF`, `NO_WHATSAPP_OPT_IN` (the old wa-v1 consent covers only `order_confirmed`; wa-v2 quote orders and wa-v3 checkout orders cover all three), `ALREADY_SENT` (queued or sent; a new courier link can be sent again) and `NOT_ALLOWED_NOW` (confirmed needs a paid order that is not cancelled; cancelled needs a cancelled or fully refunded order with more than ₹0 going back; delivery charge an open unpaid courier link on an order that is not cancelled). Templates: `WHATSAPP_CONFIRMED_TEMPLATE` (default `sks_order_confirmed`, also used by the automatic confirmation; `WHATSAPP_TEMPLATE_NAME` is no longer read), `WHATSAPP_CANCELLED_TEMPLATE` (default `sks_order_cancelled`) and `WHATSAPP_DELIVERY_CHARGE_TEMPLATE` (default `sks_delivery_charge`). They carry text only, no picture.

The admin order JSON adds `whatsappMessages: {enabled, optedIn, allowed: {order_confirmed, order_cancelled, delivery_charge}, status: {order_confirmed?, order_cancelled?, delivery_charge?, order_on_its_way?}}`, each status `queued`, `sent` or `failed`; the delivery charge status is for the current link. `order_on_its_way` is the automatic message of "Mark as sent"; without the key none was queued, and it is never in `allowed`. The older `whatsapp` field is unchanged.

The confirmed, cancelled, delivery charge, on-its-way and request-received messages go out with their header picture. When Meta refuses the template that way, the server sends the same message once more at once without the picture, so the template may have a picture header or a plain text header.

`POST /api/v1/admin/orders/:orderId/dispatch` ("Mark as sent") also queues the automatic "on its way" message (template `sks_order_on_the_way`: name, order id, courier or "the shop's delivery", tracking number or "not available"), once per order, for buyers whose consent covers order updates. It goes only while WhatsApp messages are on, within 24 hours, and not for an order that was cancelled or refunded in full in the meantime. The answer is unchanged.

### New order message for the shop

`GET /api/v1/admin/order-alert` returns `{ data: { phone, version, whatsappOn } }`: the number that gets a WhatsApp message for each paid order (`+91` and ten digits, or null for no message), `version` 0 while nothing was saved, and whether WhatsApp messages are on. `PUT /api/v1/admin/order-alert` with exactly `{"phone": "+91…" | null, "version": n}` saves it and returns the same shape with version n+1. Both use the admin session; the write has the CSRF, origin and rate limits of the other admin writes. Any other body is `400 INVALID_INPUT` (over 1 KB `413`); a version that is not the saved one is `409 ORDER_ALERT_CHANGED`. The audit event `New order message number saved` holds the last four digits only.

The message (template `sks_new_order`, `WHATSAPP_NEW_ORDER_TEMPLATE`) goes once per order that is paid, not cancelled or refunded in full, and paid within 24 hours, to the number saved at the moment of sending. Its values are the short order number, the sweets and offer boxes, the rupees paid, and city and PIN: never the customer's name, phone or street.

### New order email for the shop

With `RESEND_API_KEY` set, every order that is paid, not cancelled, refunded in full or erased, and paid within 24 hours sends one plain email through Resend to the shop's own address, whether WhatsApp messages are on or off. Without the key nothing is queued or sent. It holds the short order number, the rupees paid, the sweets and offer boxes, city and PIN, and the address of the admin's Order history page: never the customer's name, phone, street or email. On the test shop the subject starts with `TEST: `. It uses the message outbox (channel `MAIL_SHOP_ORDER`) with the row id as `Idempotency-Key`. A busy or failing Resend is tried again until 24 hours after the payment. There is no route or admin setting for it.

### Database summary for the owner

`GET /api/v1/admin/database` returns `{ data: { version, sizeBytes, tables: [{ name, rows, sizeBytes }], migrations: { applied, unfinished, newestAt } } }` to the store owner only. Other Super Admins get 403 `OWNER_REQUIRED`, and signed-out requests get the usual 403 `ADMIN_ACCESS_DENIED` of every admin route. `version` is the PostgreSQL major and minor version, such as `"18.7"`. `tables` lists the tables of the `public` schema by name, with exact row counts and their size on disk in bytes, including indexes. `migrations` counts the applied and the unfinished schema migrations, and `newestAt` is when the newest one finished, or null. The answer holds names, counts and sizes only, never row contents, and is sent with `Cache-Control: no-store`. If the summary cannot be read in time, the route answers 503 `DATABASE_SUMMARY_UNAVAILABLE`.

### Preview admin reports

- `GET /api/v1/admin/analytics?days=30&rank=units` returns gross verified Razorpay test payment amounts in integer paise, order counts, average order value, recorded delivery charges, daily totals, top products, top delivery cities and enquiry topics. Accepted periods are 7, 30, 90 and 365 days. Use `rank=revenue` to rank products by item revenue. Totals include archived orders, use the order creation date in IST and exclude pending or review payments. Item and delivery breakdowns depend on saved snapshots.
- With the PostgreSQL admin, the same route answers `{ data: { sales, previous, waiting, salesAreTest, activeProducts, archivedProducts, openEnquiries, activeOffers, orderStatuses, inquiryTopics } }`. `sales` is `{ revenuePaise, deliveryPaise, orderCount, averagePaise, keptPaise, trend: [{ day, paise, orders }], products: [{ id, label, count, paise }], cities: [{ label, count }] }`, with up to 10 products and 10 cities. It counts paid orders that are neither archived nor cancelled, by their IST order date. An order is worth its total plus a delivery charge paid later and not refunded, less its refunds that have not failed; an order refunded in full is left out. `keptPaise` is what the shop kept from the paid orders of the period that were cancelled; it is not part of `revenuePaise`. `deliveryPaise` holds the checkout delivery plus delivery charges paid later. Offer boxes are listed under the offer name with an `OFFER-<id>` id; product amounts are line totals before coupons. `previous` is `{ revenuePaise, orderCount }` for the same number of days just before the period. `waiting` is `{ toDispatch, deliveryCharge }` over all counted orders: not yet sent, and not yet sent with no delivery charge asked or paid. `salesAreTest` is true unless checkout takes live payments. The answer holds sums, product names and city names only.
- `GET /api/v1/admin/audit?days=30&action=Product+edited&offset=0` returns up to 50 events with a next offset. Audit history covers product changes, order and enquiry archives, and newly recorded product creations, status changes, and successful sign-ins and sign-outs. These endpoints require the preview admin session and send `Cache-Control: no-store`.

The migration keeps the original browser storage keys and writes restored and newly selected items to v2 keys. Legacy IDs 5–8 were assigned to different products in successive releases. Shoppers with those entries see a notice to reselect them. Unambiguous items are restored.

## Implemented catalog milestone

Run `npm run dev:api` and `npm run dev` in separate terminals. The API defaults to 127.0.0.1:3001. The Vite development server forwards /api requests to that port. The storefront and API read the same catalog module. The existing storefront renders locally, so browsing and saved bags continue to work without the API process.

| GET path | Behavior |
| --- | --- |
| /api/v1/categories | Returns five navigation categories as `{data:[{name,slug,image,route}]}`. Gift Boxes is a collection without individual catalog products. Public and cacheable (see below). |
| /api/v1/products | Returns `{data:[...],nextCursor:null}` or a cursor for the next page. Optional q matches name, description or category (up to 100 characters). category accepts a category slug. limit defaults to 20 and accepts 1–50. cursor is the exclusive numeric product ID from the previous page. Public and cacheable (see below). |
| /api/v1/special-offers | Returns the published special and combo offers as `{data:[...]}`. No query parameters. Public and cacheable (see below). |
| /api/v1/products/mysore-pak | Returns one product in the data envelope, including numeric ID, slug, name, category, categorySlug, description, image, currency and variants. Each variant carries sku, weight and pricePaise. The existing 250g Mysore Pak variant is KS-1-250g at 18000 paise. |

The weight-based identifiers use the original product ID and weight; prices can change independently. A stale or unknown product slug returns 404. Unsupported or malformed query fields return 400. Rate-limited requests return 429. Errors include a requestId and the same identifier is available in the X-Request-Id header.

The three list routes (categories, products, special offers) send `Cache-Control: public, max-age=60` and `CDN-Cache-Control: public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400` on 200 responses only. Browsers and the Vercel CDN may reuse a response for up to a minute. After that, Vercel may serve its older copy once while it refreshes in the background, or while the API is asleep or failing (for up to a day). So product, price and offer changes reach shoppers within about a minute. These routes never read or set a session or cookie. Their 400 and 5xx responses are `no-store` and a 429 carries no cache header, and the product detail, auth and admin routes stay `no-store`. Checkout amounts are always calculated on the server from current prices, never from a cached list. The catalog carries the store's existing indicative prices. Availability and approved product disclosures require business data.

## Customer reference notifications in the SQLite preview

An accepted enquiry can include `phone` in international format, for example `+919000000000`. The enquiry form collects email and phone. A new enquiry queues its ticket reference, and a verified Razorpay capture queues its order reference. The database commits the queue entry with the event. The queue tracks email and SMS independently and retries temporary failures. Previously saved records are not backfilled.

In the private `.env.admin-local` file, set `REFERENCE_NOTIFICATIONS=1` and configure `GMAIL_SMTP_USER` and `GMAIL_APP_PASSWORD` for email. For SMS, configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_MESSAGING_SERVICE_SID`. Restart the backend after editing the file. The worker polls while the preview API is running. Gmail supports App Passwords for eligible accounts with two-step verification. The SMS service needs a sender capable of sending to the customer's destination. [Nodemailer Gmail setup](https://nodemailer.com/guides/using-gmail) and [Twilio Messaging Services](https://www.twilio.com/docs/messaging/api/message-resource).

## Local Firebase admin sign-in

Start the local storefront and API with `npm run firebase:local`. Open `/account` and choose the configured Super Admin Google account to enter the dashboard. See [the local development guide](../read.md) for environment settings and shutdown instructions.

The frontend exchanges the Firebase ID token at `POST /api/v1/auth/session`. The API returns an HttpOnly session cookie and a CSRF token. Protected admin operations verify the active Super Admin session. Mutations also require the configured origin, `X-SKS-Auth: 1`, and the session?s `X-CSRF-Token`. Use `GET /api/v1/auth/me` to restore the session and `POST /api/v1/auth/logout` to sign out.

## Remaining contracts for review

### Local commerce preview

To enable synthetic delivery and stock, set `COMMERCE_TEST_DATA=1` with `NODE_ENV=development` and `HOST=127.0.0.1`. The mode accepts any six-digit PIN code beginning with 1–9. PIN code `600001` retains the local test fee of ₹50 and one-day lead time. Other PIN codes use the regional test fee of ₹90 and two-day lead time. The mode uses a 15:00 IST cutoff, Sunday closure and 12 units per SKU. These rules are synthetic and do not establish real delivery coverage.

- `GET /api/v1/pincodes/:pincode` returns serviceability, fixture charge, lead time and earliest eligible date.
- `GET /api/v1/delivery/slots?pincode=600001&date=YYYY-MM-DD` returns test slots within the 30-day preview horizon.
- `POST /api/v1/checkout/preview` accepts `{pincode,date,slotId,items:[{sku,quantity}]}`. It validates delivery and fixture stock and calculates item and delivery totals in integer paise using the current catalog. It returns an estimate without creating a checkout reference, reserving inventory, or contacting a payment provider.
- `GET /api/v1/cart`, `POST /api/v1/cart/items`, and `PATCH /api/v1/cart/items/:lineId` / `DELETE /api/v1/cart/items/:lineId` manage the loopback guest cart. Writes require `X-Cart-Request: 1`. Add takes `{sku,quantity}` and adds to any existing quantity. Patch takes `{quantity}` and sets the quantity. The returned line ID is its SKU. The guest token is an HttpOnly cookie. Cart writes refresh its 30-day lifetime.

The owner approved online-only checkout, mobile OTP and local test delivery data, a 15-minute stock hold and a 30-minute unpaid order expiry. The expiry and hold rules apply when persistent checkout and order state are implemented.

#### Razorpay test payments

In the local commerce environment, set `RAZORPAY_KEY_ID` to a Razorpay test-mode key and set `RAZORPAY_KEY_SECRET` in the same ignored server environment file. Set `RAZORPAY_WEBHOOK_SECRET` separately for signed webhook testing. Restart the API after changing credentials.

Checkout validates the pincode before review, then lists the earliest date's available fixture slots. It recalculates the item and delivery totals on slot selection. Test payment routes are opt-in loopback routes. The API creates a Razorpay order from the server's calculated amount and keeps an attempt for 30 minutes. It binds the callback to the stored provider order and checks for captured status, matching amount and INR before reporting capture. Signed `payment.captured` events can update the same record. A late capture or amount/currency mismatch remains in review. No stock, dispatch or real order is created from a test payment.

The local Razorpay checkout requires an active Firebase customer session, the configured origin, `X-SKS-Auth: 1` and the session CSRF token to create a payment. Guest catalog and quote requests remain available. `GET /api/v1/auth/checkout-profile` returns the signed-in customer's available contact and delivery fields, CSRF token and `whatsappOrderMessages` (see WhatsApp order confirmation). `PUT` on the same endpoint validates and saves those fields when the customer chooses to remember them. The signed-in account owns the profile across devices.

`POST /api/v1/payments/attempts` accepts the checkout preview input plus an optional `customer` object with `recipient`, `contact`, `street`, `city`, `state`, and optional `country`, `email`, and `giftMessage`. The preview checkout sends this object. Customer details are saved with the order snapshot and returned only by the authenticated admin order list after payment capture. Older orders can have no customer snapshot. The endpoint requires an unpredictable UUID v4 in `Idempotency-Key`. The browser uses the same header to read `GET /api/v1/payments/attempts/:reference/status` and to submit the provider response to `POST /api/v1/payments/verify`. If the provider create request has an unknown outcome, the attempt keeps its original reference and subsequent identical requests avoid creating a second provider order. `POST /api/v1/webhooks/razorpay` accepts signed raw JSON. The loopback server needs an approved public HTTPS test endpoint for direct Razorpay delivery.

The table below records the wider BRD proposal. The three catalog reads above are implemented. Other endpoints in the table are awaiting the backend BRD and scope approval. Paths are relative to /api/v1.

| Operation | Request and result | Access / constraints |
| --- | --- | --- |
| GET /categories, GET /products, GET /products/:slug | Categories; bounded cursor page with q and category; product with variants, integer INR paise, availability and approved disclosures | Public, published items only. Invalid query 400, absent product 404. |
| POST /auth/challenges, POST /auth/verify, GET /session, DELETE /session | Proposed OTP flow takes a normalized identifier, then a challenge ID and code. Return minimal session identity or revoke it. | Owner to confirm guest and login methods. Expiry, attempt limits, generic challenge response and rotated HttpOnly session cookie. |
| GET /cart, PUT /cart/items/:sku, DELETE /cart/items/:sku | Read bag, set absolute quantity, remove line. Return canonical items and estimated subtotal. | Current session only. Check bounds, stock and SKU. Merge guest and account carts under a confirmed policy. |
| POST /checkout/quote | Cart revision, delivery pincode, chosen slot and optional coupon. Return quote ID, expiry, item snapshots, shipping, discount, total and currency. | Server validates serviceability, cutoffs, price and stock. No client-supplied totals. |
| POST /orders, GET /orders, GET /orders/:id | Create from quote ID and delivery details with Idempotency-Key. Return pending order ID and state. Reads are paginated or by ID. | Verified account or approved verified guest. Server derives owner, rechecks quote and availability and atomically applies stock policy. Same key + same request returns original result. Different request or stale quote returns 409. |
| POST /orders/:id/payment-attempts, POST /payments/verify | Proposed test provider order and public checkout parameters. Verify returned payment ID, order ID and signature. Return backend-confirmed status, including pending. | Owner-bound order only. Server controls amount and currency and checks provider binding, verification and payment state. |
| POST /payments/webhooks/razorpay | Raw provider event with authenticated signature. Process once, acknowledge durably, reconcile out-of-order delivery. | Server-only secret, no browser session. Persist event and guarded order transition before acknowledging success. |
| POST /admin/products and writes to /admin/categories | Product creation and category management; see Admin categories above. | Server-enforced admin role and audit trail. Existing product edits use the PATCH endpoint above. |

Success envelope proposed as `{"data":...}`; list responses may include `nextCursor`. Error example: `{"error":{"code":"QUOTE_EXPIRED","message":"Refresh your order total."},"requestId":"..."}`. Use 201 for creation, 204 for empty success, 400 for malformed input, 401 for missing identity, 403 for denied operations, 404 for unavailable resources, 409 for state conflicts and 429 for rate limits. Do not reveal private object existence to unrelated customers.

Contract tests must cover exact request/response shapes, pagination limits, stale carts, retries, cross-customer access and server pricing. Address book, verified guest tracking, pre-orders, reviews/moderation, gifts, bulk enquiries and content APIs require owner-confirmed workflows and the backend BRD before contracts are frozen.
