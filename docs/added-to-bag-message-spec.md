# Spec delta: "added to your bag" message (V1)

Status: proposed. Owner request, 18 Dec 2026, relayed by master: when a customer adds a product, show a dark message with a green tick that says it was added, and the message must have an X (close) button. The owner said never ask questions, so the decisions below are master's and can change later. Base: origin/main e434b02.

## Objective

Today an add gives no visible message. The bag drawer opens (or the quick view closes) and the shopper has to look at the bag to see that anything happened. After this change every successful add shows one short message with a close button, and the bag opens only when the shopper asks for it.

## Current behaviour (e434b02)

- Every add goes through `addToCart` in `src/App.tsx`. It returns early when the product is unknown or out of stock. Otherwise it adds the line, then `setCartOpen(true)` opens the bag drawer and `setActiveProduct(null)` closes the quick view.
- The drawer is a modal dialog, so a message outside it would sit under the backdrop with its X unclickable.
- `ProductDetailPage.tsx` flips its button to "✓ Added to bag" for 1.4 s and has a polite screen-reader line next to it.
- No visible message anywhere else.

## New behaviour

1. Every successful add shows ONE message with a green tick: `<name>, <weight> added to your bag`.
   - "Bag" matches the site's own "Add to bag" and "Your bag".
   - The name and weight are the ones the bag line shows.
   - An offer box (`product.id < 0`, added with a placeholder `250g`) shows no gram weight: `<name> added to your bag`.
   - It covers every add path: home cards, the video quick view, the quick-view modal, the product page, the product detail page and special offers, because all use `addToCart`.
2. If nothing was added (unknown or out-of-stock product, the early return), no message shows and an old message is left as it is.
3. Adding no longer opens the bag drawer: `setCartOpen(true)` leaves `addToCart`. `setActiveProduct(null)` stays. The sticky nav bag button ("Open cart (n items)", with its count badge) is the way into the bag. Opening the bag dismisses the message. Cart contents, prices, totals and the checkout path do not change.
4. Close button: a visible X, `aria-label="Close message"`, a target of at least 44×44 px, keyboard-focusable. Escape closes the message when focus is inside it.
5. The message hides itself after about 5 s. The timer pauses while the pointer is over the message or focus is inside it, and starts again from 5 s afterwards. A new add replaces the text and restarts the timer. Messages never stack.
6. Screen readers:
   - A `role="status"` element is always mounted (like the bag drawer's status line), so the first message is announced. It holds only the message text, inside a keyed span; the close button is in the visible box beside it, so it is not read with every add, and the visible copy of the text is hidden from screen readers.
   - Focus does not move on add.
   - The message is announced once: the product page's own sr-only line is removed. The button's "✓ Added to bag" flip stays.
   - A second add of the same item remounts the message, so it is announced again.
7. Placement:
   - Fixed, near the top, just below the sticky nav and the logo that overhangs it. The top offset is measured from the header at show time and on scroll, so it never covers the nav or the bag button, also at the top of the page where the announcement bar is above the nav.
   - Centred, narrower than the viewport on a 320 px phone, with the safe-area insets respected.
   - Light text (#fff8e8) on dark green (#0f2e22), tick green (#6fdc8c): the text is above 12:1 and the tick above 8:1 on that background.
   - The site's font family.
8. `prefers-reduced-motion: reduce`: no slide or scale, only the instant show and hide.
9. No new dependencies: lucide's `Check` and `X` are already used. No inline script or style the CSP would block. The CSS is in the component's own file, not `index.css`.
10. Focus is never hidden by the message (WCAG 2.2 SC 2.4.11 Focus Not Obscured; found at 320 px by the Tester):
    - While the message shows, a `focusin` on the document whose target is outside the message and whose box overlaps the message's box dismisses the message. Focus stays where it is. The same check runs on scroll, because the page scrolls smoothly and a focused control can slide under the message afterwards. The overlap test is a small pure helper, `rectsOverlap`, with a unit test.
    - Escape pressed anywhere closes the message without moving focus (focus inside the message still goes back to what had it before). It is harmless if a dialog also handles that Escape.
    - No `scroll-padding-top` change is needed.

## Design

- `src/components/AddedToBagMessage.tsx` (new) exports `addedToBagText(product, weight)` (pure) and `AddedToBagMessage({ message, onClose })`. `message` is `{ id, text } | null`; the `id` changes on every add and keys the message, so a repeat add restarts the timer and is announced again.
- `src/components/AddedToBagMessage.css` (new) holds all its styles.
- `src/App.tsx`: one `useState` for the message, set in `addToCart` after the early return. `setCartOpen(true)` is removed from `addToCart`. The nav's `onCartOpen` also clears the message. The component is rendered once, outside every dialog, next to `ShoppingOverlays`.
- `src/pages/ProductDetailPage.tsx`: the duplicate sr-only line is removed.
- `src/pages/HomePage.tsx`: the home quick view remembers what had focus when it opened and gives focus back after an add. The bag drawer used to take focus on add; without it, removing the focused Add button would drop focus to the top of the page. Closing the quick view with its X or the backdrop is unchanged.
- Server, API, prices, totals, checkout: untouched.

## Success criteria

- A unit test for `addedToBagText`: a product with its weight, and an offer box without a weight.
- A render test: the `role="status"` container exists before the first add, empty; with a message, the close button has `aria-label="Close message"`.
- `server/checkout.browser.test.mjs`: after "Add to cart" on `/special-offers` the drawer does not open, the message shows with its close button, and the test opens the bag with the nav button before "Review checkout". This test needs Postgres; the Tester runs it once Docker is granted.
- `tsc -b --force`, the unit tests, release-smoke and the Vite build pass.
- `rectsOverlap` unit test: wholly covered, partly covered, touching edges, far apart, an element with no box.
- A keyboard pass in the browser: Tab reaches the X, Escape closes the message, focus is not lost after adding from the quick-view modal, and there is no horizontal overflow at 320 px.

## Boundaries

- Always: server-side prices and the checkout path stay as they are.
- Ask first: any new dependency, any CSP change, any change to the bag drawer itself.
- Never: put the message inside a modal dialog, or move focus on add.

## Out of scope (Deferred)

- A "View bag" button inside the message (the nav bag button is the way in for V1).
- Changing the offers page's "Add to cart" label (the browser test relies on it).
- Stacking several messages.

## Open questions

- None blocking. Master chose: no drawer on add, 5 s timer, text "<name>, <weight> added to your bag". Change them here first if the owner wants otherwise.
