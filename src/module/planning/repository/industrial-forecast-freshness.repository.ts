import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

type Db = Pick<PoolClient, "query">;
type Scope = { client_id: string; start: string; months: number };
type Forecast = { id: string; version: number; month: string; due: string; remaining: string };
export type ForecastFreshness = "UNCHANGED" | "CHANGED" | "UNKNOWN";

// Same upper horizon as readIndustrialInput, including outstanding past months.
// Each pilot materialization versions its monthly forecast. Remaining quantity
// also changes when firm call-offs consume a forecast without changing its date.
const FORECASTS = `SELECT f.id::text, f.version, f.month::text,
    f.delivery_due::text AS due, coverage.remaining_quantity::text AS remaining
  FROM public.client_contracts c
  JOIN public.client_contract_lines l ON l.contract_id=c.id AND l.active
  JOIN public.client_contract_forecasts f ON f.contract_id=c.id AND f.contract_line_id=l.id
  JOIN public.v_client_contract_forecast_coverage coverage ON coverage.forecast_id=f.id
  WHERE c.client_id=$1 AND c.status='ACTIVE' AND f.status='ACTIVE'
    AND f.month < date_trunc('month',$2::date)::date + make_interval(months => $3::int)
    AND coverage.remaining_quantity>0
  ORDER BY f.id LIMIT 2001`;

export async function readForecastStamp(db: Db, scope: Scope): Promise<string | null> {
  const { rows } = await db.query<Forecast>(FORECASTS, [scope.client_id, scope.start, scope.months]);
  // Never claim freshness for a truncated set.
  if (rows.length > 2000) return null;
  const values = rows.map(r => [r.id, r.version, r.month, r.due, r.remaining]);
  return "v1:" + createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export async function inspectClientForecasts(
  db: Db, scope: Scope, saved: unknown,
): Promise<{ freshness: ForecastFreshness; stamp: string | null }> {
  const unavailable = { freshness: "UNKNOWN", stamp: null } as const;
  if (typeof saved !== "string" || !/^v1:[0-9a-f]{64}$/.test(saved)) return unavailable;
  try {
    const current = await readForecastStamp(db, scope);
    if (!current) return unavailable;
    return { freshness: current === saved ? "UNCHANGED" : "CHANGED", stamp: current };
  } catch {
    // A failed comparison must not hide a historical plan or mark it current.
    return unavailable;
  }
}

export async function compareClientForecasts(db: Db, scope: Scope, saved: unknown): Promise<ForecastFreshness> {
  return (await inspectClientForecasts(db, scope, saved)).freshness;
}
