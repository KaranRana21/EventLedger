# EventLedger
**Replay-safe usage-credit infrastructure.** A portfolio-grade local prototype of the operational surface behind API usage billing: signed event intake, double-entry credits, transactional outbox, crash-safe retry, tenant-scoped reconciliation, and an operator console.

This is not a payment product. All identities, credits and receiver behavior are synthetic. No real credentials, billing or external services are used.

## Run locally

Node.js 24+ (built-in TypeScript stripping and SQLite); no install or external database needed.

```bash
npm start
# Open http://127.0.0.1:4317
npm test
npm run bench
```

The server binds to loopback only. Data persist in `eventledger.sqlite`; choose a separate database using `LEDGER_DB=demo2.sqlite npm start`. Use `PORT=4318 npm start` to change port.

## Five-minute demo
1. Northstar starts with 4,760 available synthetic credits. Consume 50, then resend the same event ID and payload. Balance decreases only once; reusing that ID with changed units returns 409.
2. Switch to Orbit. Its independent event and balance history stays unchanged. Switch to viewer and verify mutations are denied.
3. Send a fresh event in persistent failure mode. Wait around 7 seconds for retries and a dead letter. Filter to dead letters; as administrator, Replay. This emulates a repaired receiver; ledger postings remain unchanged.
4. Inspect the balance proof: available plus offset equals zero, two postings per event, cached balances reconcile to journal, every accepted event has an outbox record, and delivered events have receipts.
5. Export tenant-scoped CSV. Review append-only audit trail.

## Architecture
```mermaid
flowchart LR
  W[Signed webhook] --> A[HTTP boundary: HMAC + schema]
  U[Operator console] --> B[Demo identity + role check]
  B --> A
  A --> T[SQLite BEGIN IMMEDIATE]
  T --> E[(Immutable events)]
  T --> P[(Double-entry postings)]
  T --> C[(Cached balances)]
  T --> O[(Transactional outbox)]
  T --> L[(Audit)]
  O --> Q[Lease + fencing token]
  Q --> R[Simulated independent receiver]
  R --> D[(Idempotent receipts)]
  Q -->|failure| O
  Q -->|attempt 3| X[Dead letter]
  X -->|admin replay| O
  P --> Z[Reconciliation]
  C --> Z
  E --> Z
  O --> Z
  D --> Z
  Z --> U
```

## Engineering proof
- TypeScript server with native Node HTTP; native SQLite WAL, bound statements and composite tenant keys; zero runtime dependencies.
- Web dashboard built with accessible HTML/CSS and JavaScript. Responsive design, keyboard focus, live operation status, no third-party scripts.
- SHA-256 HMAC over timestamp + raw bytes; five-minute freshness window. Canonical normalized event payload hash used for same-ID conflict detection.
- Aggregate credits cannot go negative. Immutable journals represent opposite integer postings. Event, journal, balance, outbox and audit commit atomically.
- Worker claims due events using a fenced lease. After a crash between receipt and ack, downstream dedup allows safe redelivery. Retry uses exponential backoff, then dead letter; only admin can replay.
- Every read and mutation is tenant-scoped. Role enforcement is server-side. CSV neutralizes leading formula characters.
- Ten executed tests cover semantic replay, double-spend, invalid input, HMAC, tenant isolation, permissions, SQL immutability, failure/recovery, lease fencing and real HTTP API.

See [API](docs/API.md), [engineering decisions](docs/ENGINEERING.md), [benchmark](docs/benchmark.txt). [Hosted CI at 5e491ee](https://github.com/KaranRana21/EventLedger/actions/runs/52564912560) passed the test suite, local benchmark and Chromium browser acceptance workflow.

## Limitations
A runnable vertical slice, not a production-certified service. Demo auth and webhook keys are deliberately public synthetic constants (loopback only). Replace with OIDC/JWT-derived principal, vault-managed per-tenant secrets, and public ingress hardening before deployment. Simulated receiver shares the local database but commits independently; no real network service. SQLite single writer and synchronous Node endpoints limit scale. Native TypeScript execution strips types; no compile-time typecheck configured. Browser acceptance passed in hosted CI; this is not comprehensive accessibility or visual assurance. No external hosting or real money flow. Load result is local microbenchmark, not production SLA.
