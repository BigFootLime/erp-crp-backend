# Production receipt read model

## Delivery preparation after technical validation

For WAITING_TECHNICAL and PARTIALLY_AVAILABLE, the affairs list and preparation cart check for a matching order line and require every non-cancelled OF on the order to have validated technical readiness and DONE flow. This read-only eligibility check does not create a delivery note, modify a reservation or override shipment checks.

## Manufacturing order list

`GET /api/v1/production/ofs` returns `flow_stage` on each item and accepts the same optional
filter before counting and paging. The filter combines with `statut`, search and priority.

- `STOCK` includes orders in execution, paused, finished or closed whose current route has
  at least one operation and all operations done, pending a complete stock receipt.
- `DONE` requires the same route and positive posted receipts covering the declared good
  quantity within 1e-9. Each receipt must match its inbound OF movement and output lot.
  Split receipts count cumulatively. Zero good pieces without a receipt remain in `STOCK`.
- `ACTIVE` covers the remaining orders, including cancelled orders and empty routes.
  Apply `statut=EN_COURS` alongside it to list work in progress.

The list excludes superseded and preplanning revisions from operation counts.
`of-flow.sql.ts` shares the receipt evidence query with the closure guard.

## Delivery preparation

The delivery affairs list and preparation cart use the same `DONE` projection for
orders still in progress or paused. A completed route with a fully posted receipt
no longer holds a `WAITING_STOCK` order back solely because the OF has not been
closed administratively. Other open production on the order still blocks the
standard path. The existing urgency exceptions are unchanged.

This is evaluated on read, including for previously posted receipts. The receipt
reserves eligible quantities. Creating a `READY` delivery note remains a separate
authorized operation after verification of the reserved lots.

## Receipt context and traceability

Issue #1509 / U11 moves the two read-only production receipt projections to
`production-receipts.read-model.repository.ts`. The existing
`production-receipts.repository.ts` remains the public facade: it re-exports
`repoGetOfReceiptContext`, `repoGetOfTraceability` and their public result
types, so the production service, controller and HTTP routes retain their
existing imports and contracts.

The read model owns the exact existing SQL, row mapping and parameter order for
receipt context and traceability. Its shared
`resolveArticleForPieceTechnique` helper accepts the caller's query client and
is also used by the receipt command. It opens no transaction and neither
commits nor rolls back one. The two read projections continue to use the
existing pool exactly as before.

This is a structural extraction only: no endpoint, schema, authorization,
Quality rule, stock movement, reservation, audit or realtime behavior changes.
The transaction-capable Stock → Production → receipt-lane → Stock cycle remains
open for a later U11 command-unit increment. The oversized order and delivery
repositories are also outside this increment.

The historical production route regression preserves the receipt-context and
traceability HTTP/RBAC seam. The production receipt contract and realtime
producer regressions remain part of the focused verification. AST comparison
records the moved types, resolver and query bodies as unchanged; evidence is
stored outside source control with the U11 qualification output.
