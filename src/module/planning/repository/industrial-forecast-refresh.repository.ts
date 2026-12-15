import type { PoolClient } from "pg";
import { logger } from "../../../shared/observability/logger";

type Db = Pick<PoolClient, "query">;
type RunStatus = "QUEUED" | "RUNNING" | "READY" | "VALIDATED" | "FAILED";
type Scenario = {
  start: string;
  label: string;
  capacity_percent: number;
  months: number;
  weeks: number;
};
type Template = Scenario & { id: string; status: RunStatus; queued: boolean };
type Selected = Scenario & { id: string; created_at: string; client_id: string };
type Successor = { id: string; status: RunStatus };

// Use the same horizon as the forecast reader. An overdue requirement before
// the plan start is included. The upper month is exclusive.
function monthIndex(value: string) {
  return Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7)) - 1;
}

// The latest 100 summaries are the scenarios available in the planning panel.
// Never copy a historical result, validation, execution, or an arbitrary draft.
// A QUEUED row seen in the initial snapshot may already have been claimed. Only
// a queue row locked below is certain to start *after* materialization commits.
const SCENARIOS = `WITH visible AS MATERIALIZED (
  SELECT id,status,start,label,capacity_percent,months,weeks,created_at
    FROM public.industrial_plan_runs
   WHERE client_id=$1
   ORDER BY created_at DESC,id DESC LIMIT 100
), held AS MATERIALIZED (
  SELECT q.start,q.label,q.capacity_percent,q.months,q.weeks
    FROM public.industrial_plan_runs q
   WHERE q.client_id=$1 AND q.status='QUEUED'
     AND $2::date < date_trunc('month',q.start)::date + make_interval(months => q.months::int)
   ORDER BY q.id FOR UPDATE OF q
)
SELECT v.id::text, v.status, v.start::text, v.label, v.capacity_percent::float8, v.months, v.weeks,
       EXISTS (SELECT 1 FROM held h WHERE (h.start,h.label,h.capacity_percent,h.months,h.weeks)
          = (v.start,v.label,v.capacity_percent,v.months,v.weeks)) AS queued
  FROM visible v
 ORDER BY v.created_at DESC,v.id DESC`;

// Preserve the order in the panel, including distinct 26/52-week scenarios.
// now() is the start of the ADV transaction, which might predate a concurrent
// manual run it waited for. Use statement time after acquiring the client lock.
const INSERT_REFRESHES = `INSERT INTO public.industrial_plan_runs
  (client_id,start,label,capacity_percent,months,weeks,created_by,created_at)
SELECT r.client_id,r.start,r.label,r.capacity_percent,r.months,r.weeks,$2,
       statement_timestamp() + chosen.ord * interval '1 microsecond'
  FROM unnest($3::uuid[]) WITH ORDINALITY AS chosen(id,ord)
  JOIN public.industrial_plan_runs r ON r.id=chosen.id AND r.client_id=$1
 ORDER BY chosen.ord`;

async function queueRefreshes(
  db: Db, clientId: string, actor: number, earliest: string,
) {
  const { rows } = await db.query<Template>(SCENARIOS, [clientId, earliest + "-01"]);
  const selected = new Map<string, string>();
  for (const row of rows) {
    if (row.queued || row.status === "FAILED" ||
        monthIndex(earliest) >= monthIndex(row.start) + row.months) continue;
    const key = JSON.stringify([row.start, row.label, row.capacity_percent, row.months, row.weeks]);
    if (!selected.has(key)) selected.set(key, row.id);
  }
  if (!selected.size) return 0;
  const ids = [...selected.values()].reverse();
  await db.query(INSERT_REFRESHES, [clientId, actor, ids]);
  return ids.length;
}

/**
 * executeClientForecastCommandTx and manual scheduling both own the same
 * client row FOR UPDATE. Register successors in that transaction, never by GET.
 * The automatic action copies only pre-existing planner parameters. created_by
 * records the actor whose accepted forecast triggered the refresh.
 */
export async function refreshMaterializedForecastsTx(
  db: Db, clientId: string, actor: number, changedMonths: readonly string[],
) {
  if (!changedMonths.length) return;
  const earliest = [...changedMonths].sort()[0];
  await db.query("SAVEPOINT industrial_forecast_refresh");
  try {
    await queueRefreshes(db, clientId, actor, earliest);
  } catch (error) {
    // A planning service error must not roll back an accepted, materialized
    // forecast. Preserve its freshness warning and the manual recovery action.
    await db.query("ROLLBACK TO SAVEPOINT industrial_forecast_refresh");
    logger.error("industrial_forecast_refresh_unavailable", {
      failure_code: (error as { code?: string })?.code ?? "REFRESH_UNAVAILABLE",
    });
  }
  await db.query("RELEASE SAVEPOINT industrial_forecast_refresh");
}

export async function readForecastRefresh(
  db: Db, run: Selected, currentStamp: string | null,
): Promise<Successor | undefined> {
  try {
    const next = (await db.query<Successor & { stamp: string | null }>(
      `SELECT id::text,status,result #>> '{sources,client_forecast_stamp}' AS stamp
         FROM public.industrial_plan_runs
        WHERE client_id=$1 AND (created_at,id)>($2::timestamptz,$3::uuid)
          AND start=$4::date AND label=$5 AND capacity_percent=$6::numeric
          AND months=$7 AND weeks=$8
        ORDER BY created_at DESC,id DESC LIMIT 1`,
      [run.client_id, run.created_at, run.id, run.start, run.label, run.capacity_percent, run.months, run.weeks],
    )).rows[0];
    if (!next) return;
    if ((next.status === "READY" || next.status === "VALIDATED") &&
        (!currentStamp || currentStamp !== next.stamp)) return;
    return { id: next.id, status: next.status };
  } catch {
    // This optional read must never hide an archived calculation.
    return;
  }
}
