# Project Structure

## Project type
Fullstack React storefront and Express API, operated in preview or PostgreSQL/Firebase foundation modes.

## Top-level layout
- `src/`: React 18 single-page application, route dispatcher, pages, components, browser data adapters.
- `shared/`: catalog, slug, SEO, location, and support data shared by source modules.
- `server/`: Express application, preview/local stores, foundation infrastructure, identity, orders, payments, and scripts.
- `server/prisma/`: PostgreSQL Prisma schema and migrations.
- `server/generated/prisma/`: generated Prisma client output.
- `scripts/`: Firebase local startup and storefront tooling.
- `tests/`, `server/*.test.mjs`: Node test assets where present.
- `public/`, `dist/`, `dist-firebase/`: source assets and generated frontend outputs.

## Functional domains
- Storefront catalog and product discovery
- Cart, wishlist, account, checkout, order status
- Store support, locations, contact, story and gifting
- Administration, catalog mutation, analytics, audit and inquiries
- Identity and customer sessions
- Local delivery preview
- Foundation orders and Razorpay payments
- PostgreSQL catalog, inventory and refunds

## Layers
- SPA entry/routing: `src/main.tsx`, `src/App.tsx`
- Page and component presentation: `src/pages`, `src/components`
- Browser state/adapters: `src/data`, `src/firebase.ts`
- HTTP composition: `server/app.ts`, `server/index.ts`
- Route modules: `server/*.ts`, `server/infrastructure/*.ts`, `server/security/*.ts`
- Persistence: SQLite preview through `server/catalogDatabase.ts`; PostgreSQL through Prisma
- External integrations: Firebase Identity and Razorpay
