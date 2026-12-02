# Sri Kanagadhara Sweets - Full Project Analysis

## Overview

Sri Kanagadhara Sweets is a full-stack TypeScript application for a sweets and savouries storefront. It combines a React single-page application, an Express API, PostgreSQL/Prisma foundation services, Firebase identity, Redis-backed limits, and local preview storage.

The project supports multiple runtime configurations:

- Preview or local catalog mode with bundled catalog data and SQLite storage
- Firebase local mode with loopback-only development controls
- PostgreSQL foundation mode for catalog, identity, orders, inventory, payments, refunds, and reconciliation
- Firebase-hosted frontend output with a separate API deployment

The project intentionally separates runtime modes so that development tooling and test infrastructure do not silently enable production behavior.

## Runtime topology

```text
Browser SPA
  |
  +-- React Router pages
  +-- Browser catalog/cart/wishlist adapters
  +-- Firebase client authentication
  |
  v
Express API
  |
  +-- Catalog and delivery routes
  +-- Identity/session routes
  +-- Customer order routes
  +-- Payment and webhook routes
  +-- Admin routes
  |
  +-- PostgreSQL / Prisma
  +-- Redis
  +-- Firebase Admin
  +-- Razorpay test/live service credentials
  +-- SQLite preview catalog storage
```

Primary runtime entry points are [src/main.tsx](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/src/main.tsx), [src/App.tsx](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/src/App.tsx), [server/index.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/index.ts), and [server/app.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/app.ts).

## Frontend structure

- `src/pages/`: route-level storefront, account, checkout, admin, support, and service pages
- `src/components/`: reusable storefront, navigation, cart, modal, form, and product components
- `src/data/`: catalog, Firebase, cart, wishlist, location, and browser configuration adapters
- `src/App.tsx`: route composition and application-level navigation
- `src/main.tsx`: React bootstrap
- `public/`: static images and public assets
- `shared/`: catalog, location, slug, and SEO data shared across application surfaces

The storefront UI uses React 18, React Router 7, Vite 6, Tailwind CSS 3, GSAP, Motion, AOS, and Lucide.

## Backend structure

- `server/app.ts`: Express composition and route registration
- `server/index.ts`: environment initialization and service construction
- `server/security/identity.ts`: Firebase identity, application sessions, CSRF, and role middleware
- `server/adminSession.ts`: isolated local password admin session flow
- `server/infrastructure/customerOrders.ts`: customer order creation and order reads
- `server/infrastructure/commercePayments.ts`: payment creation, ownership checks, capture, and reconciliation routes
- `server/infrastructure/foundation.ts`: PostgreSQL foundation services
- `server/catalogDatabase.ts`: SQLite preview and catalog storage
- `server/specialOffers.ts`: validated offer fields, media processing, and local SQLite offer storage
- `server/infrastructure/foundationSpecialOffers.ts`: persistent PostgreSQL offers and media in foundation mode
- `server/delivery.ts`: delivery preview and checkout slot logic
- `server/guestCart.ts`: guest cart session storage
- `server/locations.ts`: location lookup routes
- `server/inquiries.ts`: customer inquiry submission
- `server/razorpayTest.ts`: legacy test-payment routes
- `server/prisma/schema.prisma`: foundation data model

## Core domains

### Storefront

The storefront provides home, catalog, product detail, gift box, story, contact, support, service, and not-found pages. Catalog pages read storefront state and local or HTTP catalog adapters.

### Commerce

The commerce domain covers cart, wishlist, saved checkout details, address selection, stock holds, order creation, delivery slots, payment attempts, captures, refunds, and reconciliation.

### Identity

Firebase identity is exchanged for server-managed application cookies. Customer and super-admin sessions are role-separated and protected by CSRF/origin checks for state-changing requests.

### Administration

The admin surface manages catalog products, special and combo offers (including discounts, cover images and short videos), inquiries, orders, payments, analytics, and audit history. Foundation admin access also uses Firebase-backed identity.

### Data foundations

PostgreSQL models include customers, administrators, addresses, categories, products, variants, inventory days, orders, payments, payment events, refunds, offer records, and uploaded offer media. SQLite remains the preview/local catalog store.

## Technology stack

See [tech-stack.md](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.github/modernize/rearchitecture/artifacts/tech-stack.md).

Key versions and dependencies:

- React 18.3.1
- React Router 7.18.6
- Vite 6.0.5
- TypeScript 5.6.2
- Express 5.2.1
- Prisma 7.10.1
- PostgreSQL 17
- Redis 8
- Firebase Admin 14.5.1
- Zod 4.6.7
- Node.js 22 type definitions

## Architecture artifacts

Source-anchored artifacts are stored in [.github/modernize/rearchitecture/artifacts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.github/modernize/rearchitecture/artifacts).

- [Architecture index](.github/modernize/rearchitecture/artifacts/architecture_index.md): implementation navigation
- [Unit graph](.github/modernize/rearchitecture/artifacts/unit_graph.yaml): 21 externally triggered units
- [Migration boundary](.github/modernize/rearchitecture/artifacts/migration_boundary.yaml): no rewrite scope is currently declared
- [Project structure](.github/modernize/rearchitecture/artifacts/project-structure.md)
- [Technology stack](.github/modernize/rearchitecture/artifacts/tech-stack.md)
- [Data model](.github/modernize/rearchitecture/artifacts/data-model.md)
- [Wire contracts](.github/modernize/rearchitecture/artifacts/wire_contracts.yaml)
- [Shared modules](.github/modernize/rearchitecture/artifacts/shared_modules.yaml)
- [Cross-unit state](.github/modernize/rearchitecture/artifacts/cross_unit_state.yaml)
- [Seams](.github/modernize/rearchitecture/artifacts/seams.yaml)

## Development commands

```powershell
npm run dev
npm run firebase:local
npm run build
npm test
npm run db:validate
docker compose --env-file .env.foundation -f compose.foundation.yml up
```

Environment files are intentionally ignored. Keep real credentials outside source control and use `.env.example` as the template.

## Known operational modes

The project has three important state boundaries:

1. Browser state for cart, wishlist, preferences, and authentication
2. Preview state in SQLite or in-process guest/local admin stores
3. Foundation state in PostgreSQL, Redis, Firebase, and Razorpay

Mode validation prevents combinations that could enable local Firebase or test-payment behavior outside the intended loopback environment.
