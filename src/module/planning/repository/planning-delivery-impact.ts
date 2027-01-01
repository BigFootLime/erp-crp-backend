import type { PoolClient } from "pg";
import { executionSources } from "../../commande-client/repository/commande-client-execution.sql";
import type { CentralTask, PlanningDeliveryImpact, ScheduleResult } from "../types/planning-central.types";

type DeliveryRow = Omit<PlanningDeliveryImpact, "steps" | "ofNumber">;

// Use only the orders supplied by the OFs of this simulation. A split promise
// is an individual obligation. Old revisions and delivered quantities are not open.
const deliveries = `
WITH affected AS (
  SELECT id FROM public.ordres_fabrication WHERE id=ANY($1::bigint[]) AND statut<>'ANNULE'
), sources AS (
  SELECT id AS of_id, id AS source_id FROM affected
  UNION
  SELECT src.producer_id, src.source_id FROM (${executionSources}) src
    JOIN affected a ON src.producer_id=a.id WHERE src.quantity>COALESCE(src.received_quantity,0)
)
SELECT DISTINCT ON (s.of_id, line.id, p.id)
  s.of_id::int AS "ofId", cc.numero AS "orderNumber", cc.id::int AS "orderId",
  COALESCE(latest.ar_reference, original.ar_reference) AS reference, original.ar_reference AS "originalReference",
  COALESCE(p.due_date, line.delai_client)::text AS due,
  r.initial_due_date::text AS "originalDue", departure.due_date::text AS departure,
  (p.quantity-COALESCE(sent.qty,0))::float8 AS remaining
FROM sources s
JOIN public.ordres_fabrication owner ON owner.id=s.source_id
JOIN public.commande_ligne line ON line.id=owner.commande_ligne_id
JOIN public.commande_client cc ON cc.id=line.commande_id AND cc.order_type IS DISTINCT FROM 'INTERNE'
  AND (owner.commande_id IS NULL OR owner.commande_id=cc.id)
LEFT JOIN public.delivery_promise_roots r ON r.line_id=line.id AND r.commande_id=cc.id
LEFT JOIN public.delivery_promise_parts p ON p.root_id=r.id AND p.retired_at IS NULL
LEFT JOIN public.commande_ar_log original ON original.id=r.ar_id AND original.commande_id=cc.id
  AND original.status='SENT' AND original.sent_at IS NOT NULL
LEFT JOIN LATERAL (
  SELECT a.ar_reference FROM public.commande_ar_log a
  WHERE a.commande_id=cc.id AND a.status='SENT' AND a.sent_at IS NOT NULL
  ORDER BY a.sent_at DESC,a.id DESC LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT sum(sh.quantity) AS qty FROM public.delivery_promise_shipments sh WHERE sh.part_id=p.id
) sent ON true
LEFT JOIN LATERAL (
  SELECT ev.due_date FROM public.delivery_promise_departure_events ev
  WHERE ev.part_id=p.id AND ev.root_id=r.id
  ORDER BY ev.root_version DESC,ev.created_at DESC,ev.id DESC LIMIT 1
) departure ON true
WHERE r.id IS NULL OR p.quantity>COALESCE(sent.qty,0)
ORDER BY s.of_id,line.id,p.id`;

export async function readPlanningDeliveryImpacts(
  tx: Pick<PoolClient, "query">, tasks: CentralTask[], result: ScheduleResult
): Promise<PlanningDeliveryImpact[]> {
  const moved = new Map(result.changes.map(change => [change.taskId, change.after.end]));
  const ids = new Set(tasks.flatMap(t => t.ofId != null && !t.internal && moved.has(t.id) ? [t.ofId] : []));
  if (!ids.size) return [];
  const routes = new Map<number, CentralTask[]>();
  for (const task of tasks) {
    if (task.ofId == null || !ids.has(task.ofId) || task.source !== "OPERATION") continue;
    const route = routes.get(task.ofId) ?? [];
    route.push(task);
    routes.set(task.ofId, route);
  }
  const { rows } = await tx.query<DeliveryRow>(deliveries, [[...ids]]);
  const summaries = new Map<number, Pick<PlanningDeliveryImpact, "ofNumber" | "steps">>();
  for (const [id, route] of routes) {
    route.sort((a,b) => (a.phase ?? 0) - (b.phase ?? 0) || a.id.localeCompare(b.id));
    summaries.set(id, {
      ofNumber: route[0].ofNumber ?? route[0].reference,
      steps: route.map(task => {
        const before = task.actual?.end ?? task.committed?.end ?? task.forecast?.end ?? null;
        return { phase: task.phase ?? null, kind: task.operationType ?? task.view, label: task.label, before,
          after: task.actual?.end ?? moved.get(task.id) ?? result.forecasts[task.id]?.end ?? before };
      })
    });
  }
  return rows.flatMap(row => {
    const route = summaries.get(row.ofId);
    return route ? [{ ...row, ...route }] : [];
  });
}
