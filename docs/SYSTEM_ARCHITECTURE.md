# Enterprise system architecture

The existing React storefront and Express API remain the migration baseline. The foundation adds PostgreSQL, Prisma and a Redis client in a separate disposable runtime mode. Catalog reads in this mode use the bundled catalog in memory.

```mermaid
flowchart TD
  Browser["Customer and admin browser"] --> Edge["CDN, WAF and same-origin HTTPS routing"]
  Edge --> Static["React storefront and admin"]
  Edge --> LB["API load balancer"]
  LB --> A["Express instance A"]
  LB --> B["Express instance B"]
  A --> PG["Private PostgreSQL"]
  B --> PG
  A --> Redis["Private Redis"]
  B --> Redis
  A --> Firebase["Firebase identity"]
  B --> Firebase
  A --> Razorpay["Razorpay"]
  B --> Razorpay
  Razorpay -->|"Signed webhook"| Edge
  PG --> Workers["Outbox relay and BullMQ workers"]
  Workers <--> Redis
  Workers --> Razorpay
  Workers --> Notify["Notification providers"]
  A --> Media["Object storage"]
  B --> Media
  PG --> Backup["Encrypted backups"]
  A --> Ops["Logs, metrics and alerts"]
  B --> Ops
  Workers --> Ops
```

The diagram describes the target deployment. The foundation currently implements pooled PostgreSQL access, Redis connectivity and health probes. Firebase, shared sessions, payment workers, object storage and the production edge are later phases.

Firebase proves identity. Express will authorize each protected request by session, resource ownership and permission. PostgreSQL owns durable orders and the audit trail. Redis will hold expiring session and rate-limit state. Workers will consume committed outbox events to reconcile payments and deliver notifications. Public product images can use the CDN. Private customer exports need authenticated access and signed object URLs.

Deploy one migration job before rolling out compatible API instances. Keep PostgreSQL and Redis on private networks. Retain the local SQLite preview until catalog and commerce cutover tests pass against a verified data copy.
