# Data Model

The authoritative schema is `server/prisma/schema.prisma`. It targets PostgreSQL.

## Entities
- `Customer`: customer identity keyed by Firebase UID; checkout details and address/order relationships.
- `Administrator`: one migration-constrained super administrator (`id = 1`) linked to Firebase UID.
- `CustomerAddress`: cascade-owned customer addresses with recipient, postal and default-address fields.
- `Category`: active catalog category with unique slug and products.
- `Product`: active, featured catalog item linked to category, variants and media.
- `ProductVariant`: SKU, weight, price, stock-days and order-line relationships.
- `InventoryDay`: variant dispatch-date stock row, composite primary key `(variantId, dispatchDate)`.
- `CommerceOrder`: customer order, idempotency key, intent hash, address JSON, totals, hold/expiry timestamps and payment.
- `CommercePayment`: one-to-one order payment, provider IDs, state, reconciliation fields and event/refund rows.
- `CommerceRefund`: refund request, provider ID, amount, reason and state.
- `CommercePaymentEvent`: provider event dedupe key and payload hash.
- `CommerceOrderLine`: order snapshot of SKU, product name, weight, quantity and prices.
- `ProductMedia`: ordered product media object keys.

## Relationships
- Customer 1-to-many addresses, orders
- Category 1-to-many products
- Product 1-to-many variants and media
- ProductVariant 1-to-many inventory rows and order lines
- CommerceOrder 1-to-one payment and 1-to-many order lines
- CommercePayment 1-to-many events and refunds

## Key entities
- `CommerceOrder`: cross-unit stock hold and payment reservation state
- `CommercePayment`: provider reconciliation state
- `ProductVariant`: catalog SKU, weight, price and inventory
- `Customer`: identity, status and persisted checkout details
- `InventoryDay`: dispatch-date stock
- `CustomerAddress`: persisted delivery address
