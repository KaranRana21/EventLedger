# API contracts
Base: http://127.0.0.1:4317. JSON request bodies, max 16 KiB. Response errors use `{"error":"reason"}`. Except webhook and health, API uses demo bearer `demo-<tenant>-<role>` where tenant is northstar/orbit, role viewer/operator/admin.

| Method/path | Permission | Semantics |
| --- | --- | --- |
| GET /health | public (loopback) | service status |
| GET /api/dashboard | viewer+ | scoped summaries, latest 100 events and audits, reconciliation |
| GET /api/reconcile | viewer+ | invariant report |
| GET /api/export.csv | viewer+ | scoped event export |
| POST /api/webhook | HMAC | signed event, 201 new, 200 duplicate |
| POST /api/simulate | operator+ | local authorized event simulator |
| POST /api/worker/tick | operator+ | process only tenant's due messages |
| POST /api/outbox/:id/replay | admin | requeue dead letter after synthetic recovery |

Webhook must supply `X-Tenant`, `X-Timestamp` (epoch seconds), `X-Signature` (lowercase hex SHA-256 HMAC of `timestamp.body`). Signature has five-minute skew bound; replay safety is ledger event idempotence, not a nonce store. Unknown keys, invalid signature or cross-tenant signature return 401.

Body fields: `id` 1–96 chars from letters, digits, dot, underscore, colon, hyphen; `type` credit.granted or credit.consumed; `units` integer 1–1,000,000; optional `note` max 240 chars; `delivery` ok/transient/fail (simulation). No tenant supplied in body. 422 invalid input; 409 conflicting same-ID payload, insufficient credits or limit; 403 role insufficient; 404 absent resource.

### Signed webhook demonstration (Bash)
```bash
body='{"id":"signed-001","type":"credit.consumed","units":7}'
ts=$(date +%s)
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac 'demo-northstar-webhook-secret' -hex | awk '{print $NF}')
curl -i -X POST http://127.0.0.1:4317/api/webhook \
 -H 'Content-Type: application/json' -H 'X-Tenant: northstar' \
 -H "X-Timestamp: $ts" -H "X-Signature: $sig" --data-binary "$body"
curl -H 'Authorization: Bearer demo-northstar-viewer' http://127.0.0.1:4317/api/reconcile
```
