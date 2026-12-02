# Architecture Index

## Implementation Guide

This index is not the full contract. Do not implement from this file alone; follow the artifact paths below.

### Global artifacts
- `unit_graph.yaml`: all implementation units, source anchors, signatures, dynamic entrypoints and shared references.
- `migration_boundary.yaml`: implementation scope. Check `must_rewrite`; `source_anchors` are not rewrite targets.
- `shared_modules.yaml`: filter rows by `used_by_units` containing the assigned unit.
- `wire_contracts.yaml`: filter rows by `unit == <assigned-unit>`.
- `cross_unit_state.yaml`: filter flows where `writer.unit` or `reader.unit` equals the assigned unit.
- `seams.yaml`: filter cuts where `cut_between.migrated_side` or `cut_between.frozen_side` equals the assigned unit.
- `unit_decomposition.yaml` per unit: candidate splits only; `commit: false`.

## Unit navigation

### Unit: home-page
- external trigger: page `/`
- must read: `units/home-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: catalog-storefront and shopping-storage shared modules; catalog contract when catalog API is called
- completion evidence: list artifacts read, preserve loader/navigation/cart/wishlist behavior, unresolved runtime checks, build/test evidence

### Unit: catalog-page
- external trigger: `/shop-all`, `/sweets`, `/savouries`
- must read: `units/catalog-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: catalog-storefront, shopping-storage and catalog-client shared modules; catalog API contracts
- completion evidence: preserve filtering, wishlist/cart, category and image behavior; report verification

### Unit: product-detail
- external trigger: product detail routes
- must read: `units/product-detail/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: catalog-storefront shared module and catalog API
- completion evidence: preserve weight selection, add-to-cart, unavailable product behavior

### Unit: gift-boxes
- external trigger: `/gift-boxes`
- must read: `units/gift-boxes/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: catalog-storefront shared module
- completion evidence: preserve collection and navigation behavior

### Unit: story-page
- external trigger: `/our-story`
- must read: `units/story-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: none
- completion evidence: preserve page content/navigation behavior

### Unit: contact-page
- external trigger: `/contact`
- must read: `units/contact-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: location-fields only if directly reused
- completion evidence: preserve contact form and unavailable-email behavior

### Unit: customer-support
- external trigger: support route family
- must read: `units/customer-support/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: location-fields and inquiries contract
- completion evidence: preserve topic routing, FAQ disclosure, inquiry submission and error behavior

### Unit: customer-commerce
- external trigger: checkout/account/order routes
- must read: `units/customer-commerce/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: shopping-storage/location-fields; identity, order, payment and delivery contracts
- completion evidence: preserve sign-in gate, address validation, delivery preview, reservation and status behavior

### Unit: admin-page
- external trigger: `/admin` route family
- must read: `units/admin-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: catalog-storefront/catalog-client; admin and identity contracts
- completion evidence: preserve sign-in, product/inquiry/order controls and exit confirmation

### Unit: service-page
- external trigger: service and error routes
- must read: `units/service-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: none
- completion evidence: preserve maintenance/store/error rendering

### Unit: not-found-page
- external trigger: unknown SPA route
- must read: `units/not-found-page/behavior.yaml`, `bindings.yaml`, `unit_decomposition.yaml`
- relevant global rows: none
- completion evidence: preserve not-found navigation

### Server units
Read the exact `units/<name>/` behavior, bindings and decomposition files listed below. Filter the named global contracts and shared modules for each unit.

- `catalog-api`: HTTP catalog contract; shared catalog-storefront; behavior `units/catalog-api/{behavior,bindings,unit_decomposition}.yaml`
- `location-api`: location contract; Prisma foundation; `units/location-api/...`
- `identity-api`: identity contract, identity-session and prisma-foundation; `units/identity-api/...`
- `customer-orders-api`: order contract, Prisma foundation and identity-session; `units/customer-orders-api/...`
- `commerce-payments-api`: payment contract, Prisma foundation and identity-session; `units/commerce-payments-api/...`
- `admin-api`: admin contract, Prisma foundation and identity-session; `units/admin-api/...`
- `inquiries-api`: inquiry submission contract and identity-session; `units/inquiries-api/...`
- `delivery-api`: delivery contract; `units/delivery-api/...`
- `guest-cart-api`: local cart contract; `units/guest-cart-api/...`
- `legacy-razorpay-api`: legacy test-payment contract and frozen-seam row; `units/legacy-razorpay-api/...`
