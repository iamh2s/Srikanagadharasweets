# Spec delta: admin-editable announcement bar (V1)

Status: proposed. Owner request, 7 Dec 2026: "make address bar above the nav bar as editable by admin". This means the scrolling message bar above the storefront nav. The owner approved building it without further questions.

## Objective

Today the bar shows a fixed list from the code. Any signed-in admin can change, add, remove and reorder its messages on the admin page, with no release needed.

## Current behaviour

`announcementMessages` (6 strings) in `src/data/storefront.ts` flows through `App.tsx` to `AnnouncementBar`. The bar scrolls, has a pause button and a screen-reader copy, and shows the first message in bold.

## New behaviour

### Shared defaults

`shared/announcements.ts` holds:
- `defaultAnnouncements`: today's 6 messages as literal text. The first is `Delivery All Over India` (until 10 Dec 2026 it was `Free Shipping on Orders Above ₹999`, which the delivery policy no longer offers).
- `ANNOUNCEMENT_LIMITS = { maxMessages: 8, maxLength: 90 }`.

### Routes

`GET /api/v1/announcements` is public.
- It returns `200 {"data":{"messages":[...]}}`: the saved list, or the defaults when nothing is saved or there is no database (preview mode).
- Header: `Cache-Control: public, max-age=60`.

`GET /api/v1/admin/announcements` returns:
- `200 {"data":{"messages":[...],"version":n,"updatedAt":"ISO"|null}}`, with no-store.
- `version` 0 and `updatedAt` null mean the list has never been saved, so the defaults are shown.

`PUT /api/v1/admin/announcements` takes a JSON body of at most 4 KB: `{"messages":[...],"version":n}`.
- On success it returns 200 with the same shape as the admin GET and `version` n+1.
- Errors:
  - 400 `INVALID_INPUT`
  - 409 `ANNOUNCEMENTS_CHANGED` when `version` is stale
  - the usual admin 401, 403 and 429
- It uses the same guards as offer writes: adminOnly, origin and CSRF checks, the rate limit, and recheckAdmin before saving.
- Each save writes one audit event. The admin uid never appears in a public response.

### Validation

The server is the authority:
- 1 to 8 messages.
- Each message is trimmed and has 1 to 90 characters, counted as code points.
- No control characters and no line breaks.
- No lone surrogates (half of an emoji pair).
- Anything else gets a 400 and changes nothing.

### Storage

- One additive migration adding one table. It holds one row with the ordered list, `version`, `updatedAt` and `updatedBy` (the admin uid).
- The same table goes into the MySQL schema on `codex/mysql-foundation`.

### Storefront

- The bar never waits for the API. It shows the last saved list this browser has seen (from localStorage, validated) or else the defaults.
- It fetches the public list once per page load, then updates the bar and the stored copy. If the fetch fails, it keeps what it shows.
- Messages are text only, never HTML.

### Admin page

An "Announcement bar" panel sits next to Special Offers. It uses the shared Field and forms.css.
- One field per message, with a character count.
- Buttons: Add message (up to 8), Remove, Move up, Move down, Save.
- Hint: "Shown on every page, in this order. The first message is bold."
- On success: "Saved. Customers see the new messages within a minute."
- On 409: a message saying that someone else changed the messages, with a Reload button.

## Success criteria

1. An admin saves a new list. Within a minute, a fresh storefront load shows it in order, with the first message in bold.
2. These all get a 400 and change nothing:
   - 0 messages, or 9 messages
   - a message of 91 characters
   - a line break or a control character
   - a lone surrogate
   - a value that is not a string
3. A stale version gets a 409 and changes nothing.
4. Writes are refused, as for offers, when the caller is signed out, is not an admin, comes from the wrong origin, or has no CSRF token.
5. With the API down or asleep, the bar appears at once (stored list or defaults), with no layout shift. The pause button and the screen-reader copy still work.
6. A message like `<b>hi</b>` shows as that literal text.
7. The migration is additive, and Release 5 code still runs on the new schema, so a rollback is safe. Preview mode with no database serves the defaults.
8. The panel works by keyboard at 320, 390 and 1280 px. Admin fields are 16 px on phones.

## Must not change

- The bar's look and motion, the pause control and the screen-reader copy.
- The other admin sections.
- Every other route.

## Out of scope (deferred)

- Turning the bar off. It needs 0 messages and a layout check.
- Start and end dates, links, colours or icons per message.
- A "reset to the standard messages" button. Admins can retype the messages.
- Free-shipping rules at checkout. They wait for the owner's delivery answers; the ₹999 is only text today.
