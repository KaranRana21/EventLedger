# Engineering decisions and interview discussion

## Product discovery / acceptance
Synthetic customer: usage-metered SaaS business with intermittent downstream receiver failures. Problem: duplication, silent credit drift, confusing dead letters and cross-customer data exposure. Design partner acceptance: no duplicate debit on retry, no negative balance under racing debits, clear delivery recovery, scoped data access, independent reconciliation. Demonstrate with `npm test` and console. No real discovery interviews or customer adoption claimed.

## Invariants
- Every accepted event is a tenant-scoped idempotency key, semantic payload hash verified on repeat.
- A journal has exactly two nonzero postings, opposite sums, available signed amount matching event magnitude and type.
- Available remains nonnegative and bounded. Journal sum matches cached balance. Outbox exists per accepted event. Delivered implies receipt.
- A database transaction makes balance debit and journal atomic under concurrent requests. BEGIN IMMEDIATE serializes SQLite writers. Race test starts eight independent worker-thread connections against one file. One unique spend succeeds; three repeats dedup; four competing spends fail.
- Append-only SQL triggers prevent app-level journal/event/audit changes. They are not tamper-proof against a privileged DB owner.

## At-least-once delivery, not exactly-once networking
Outbox insertion shares the transaction with accepted event. Claim transaction moves due row to leased with 30-second expiry and random fencing token. Receiver stores deduplicated receipt independently. Finish transaction checks token, so stale workers cannot ack after a new lease. A crash after receipt but before ack causes redelivery; repeated receiver insert is idempotent. Explicit failure backs off 2s, then 4s, then dead. Repeated process crashes can continue to re-lease rather than enter dead state: production should cap total claim attempts and separately distinguish unknown delivery from confirmed failure. Admin replay repairs only synthetic delivery mode, not immutable input.

## Threat model
Wrong-tenant identifier, signature misuse, payload conflict, negative balances, duplicated sends, unsafe CSV and browser script injection. Bound query parameters, composite keys, explicit tenant constraints, server-side role gate, HMAC timing-safe comparison, timestamp skew, byte bound, safe DOM textContent, no external scripts, security headers and spreadsheet escaping are implemented. Local public demo tokens and secrets cannot be used as production authentication. No TLS locally. No distributed rate limiting, external security scan, SSO, or secrets rotation. Full journal is numerically bounded at account level; extreme lifetime totals beyond safe JavaScript integer size would need decimal/bigint conversion and more constraints.

## Scale-up proposal
- Postgres tenant plus event unique constraint, transactional balance row locking or serializable transactions; pool, async queries, server-side cursor pagination.
- Worker claim `SELECT ... FOR UPDATE SKIP LOCKED`; async receiver over HTTP; receipt key propagated to recipient. Queue notification accelerates claim, periodic sweep prevents lost signals.
- Tenant scoped OIDC membership on server, row level security defense in depth, secret manager, signed request key rotation and per-tenant limits.
- Redis is optional for transient caching, not ledger truth. No payment integrations until an audited regulated design.
- Unit tests and HTTP/integration tests become staging regression. Fault injection for network loss, storage failure, replica lag and recovery. Track p95 intake, conflict rate, delivery age, retry count, dead-letter age, and reconciliation failures. Benchmark in realistic environment before making performance claim.

## Deployment / runbook
Do not expose this demo publicly. For local incidents: export scope-specific CSV, check reconciliation, inspect immutable audit, inspect outbox state, replay dead work using admin only after simulated recovery. If reconciliation fails, stop writes and preserve database before investigating; do not edit immutable postings. Back up SQLite using its online backup API or stop service and copy DB safely. Restore a copy and rerun reconciliation before use.

## Resume bullet (after personally running and understanding the project)
Built a synthetic multi-tenant usage-credit ledger with HMAC intake, concurrency-safe debit, transactional outbox and crash-recovery fencing; verified replay, tenant isolation and journal invariants through automated tests. Add measured benchmark only with local test context and actual ownership. Be ready to explain why idempotency isn't exactly-once networking; why a double-entry offset balance is not real revenue; tradeoffs of SQLite and Postgres; why replay must not mutate postings.
