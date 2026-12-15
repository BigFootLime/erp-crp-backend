import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { readForecastRefresh, refreshMaterializedForecastsTx } from "./industrial-forecast-refresh.repository";

vi.mock("../../../shared/observability/logger", () => ({ logger: { error: vi.fn() } }));
const scope = {
  id: "original", client_id: "002", created_at: "2026-12-15 13:25:26.262667+00",
  start: "2026-12-15", label: "Plan de référence", capacity_percent: 100, months: 18, weeks: 52,
};
const ready = { ...scope, status: "READY", queued: false };

function fixture(rows: unknown[]) {
  const calls: [string, unknown[]][] = [];
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    calls.push([sql, values]);
    if (sql.includes("WITH visible") || sql.startsWith("SELECT id::text,status")) return { rows };
    return { rows: [] };
  });
  const db = { query } as unknown as Pick<PoolClient, "query">;
  return { calls, query, db, inserts: () => calls.filter(([sql]) => sql.startsWith("INSERT")) };
}

describe("PC-33, inscription des seuls scénarios concernés", () => {
  it("DP03 reprend les horizons 26 et 52, dédoublonne les paramètres et conserve la dernière sélection", async () => {
    const { db, calls, inserts } = fixture([
      ready,
      { ...ready, id: "old" },
      { ...ready, id: "short", weeks: 26, status: "VALIDATED" },
      { ...ready, id: "other", label: "Autre" },
      { ...ready, id: "capacity", capacity_percent: 92.15 },
      { ...ready, id: "period", months: 15 },
      { ...ready, id: "start", start: "2026-12-01" },
      { ...ready, id: "broken", status: "FAILED" },
    ]);
    await refreshMaterializedForecastsTx(db, "002", 9, ["2027-07"]);
    expect(calls[1][1]).toEqual(["002", "2027-07-01"]);
    expect(calls[1][0]).toContain("WHERE client_id=$1");
    expect(calls[1][0]).toContain("ORDER BY created_at DESC,id DESC LIMIT 100");
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0][1]).toEqual(["002", 9, ["start", "period", "capacity", "other", "short", "original"]]);
    expect(inserts()[0][0]).toContain("r.id=chosen.id AND r.client_id=$1");
    expect(inserts()[0][0]).toContain("r.client_id,r.start,r.label,r.capacity_percent,r.months,r.weeks,$2");
    expect(calls.map(c => c[0]).join(" ")).not.toMatch(/stock_reserv|validated_by|UPDATE public|DELETE|industrial_proposal_executions/i);
  });

  it.each([
    { months: ["2027-07"], eligible: false },
    { months: ["2027-08", "2027-07"], eligible: false },
    { months: ["2027-06", "2027-07"], eligible: true },
    { months: ["2027-08", "2027-05"], eligible: true },
    { months: ["2026-11"], eligible: true },
    { months: ["2026-12", "2027-06"], eligible: true },
  ])("respecte la fin exclusive et les retards, $months", async ({ months, eligible }) => {
    const { db, inserts } = fixture([{ ...ready, months: 7, weeks: 26 }]);
    await refreshMaterializedForecastsTx(db, "002", 9, months);
    expect(inserts().length).toBe(Number(eligible));
  });

  it("ne lit rien sur une reprise sans changement", async () => {
    const { db, calls } = fixture([ready]);
    await refreshMaterializedForecastsTx(db, "002", 9, []);
    expect(calls).toHaveLength(0);
  });

  it("réutilise le QUEUED verrouillé, y compris si un autre calcul est déjà lancé", async () => {
    const { db, calls, inserts } = fixture([
      { ...ready, queued: true, status: "QUEUED" },
      { ...ready, queued: true, status: "RUNNING", id: "running" },
      { ...ready, queued: true, id: "prior" },
    ]);
    await refreshMaterializedForecastsTx(db, "002", 9, ["2027-07"]);
    expect(inserts()).toHaveLength(0);
    expect(calls[1][0]).toContain("q.client_id=$1 AND q.status='QUEUED'");
    expect(calls[1][0]).toContain("FOR UPDATE OF q");
    expect(calls[1][0]).toContain("(v.start,v.label,v.capacity_percent,v.months,v.weeks)");
    expect(calls.at(-1)?.[0]).toContain("RELEASE SAVEPOINT");
  });

  it.each(["RUNNING", "QUEUED"])("prépare un seul successeur si le worker a déjà pris la main (%s)", async status => {
    const { db, inserts } = fixture([{ ...ready, status, queued: false }, { ...ready, id: "prior" }]);
    await refreshMaterializedForecastsTx(db, "002", 9, ["2027-07", "2027-08"]);
    expect(inserts().map(i => i[1])).toEqual([["002", 9, ["original"]]]);
  });

  it("isole un refus de la file sans compromettre l'acceptation ADV", async () => {
    const { db, query } = fixture([ready]);
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [ready] }).mockRejectedValueOnce({ code: "42501" });
    await expect(refreshMaterializedForecastsTx(db, "002", 9, ["2027-07"])).resolves.toBeUndefined();
    expect(query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual([
      "ROLLBACK TO SAVEPOINT industrial_forecast_refresh", "RELEASE SAVEPOINT industrial_forecast_refresh",
    ]);
  });
});

describe("PC-33, lecture du successeur sans réécriture", () => {
  it.each(["QUEUED", "RUNNING", "READY", "VALIDATED", "FAILED"])("annonce %s sans exposer l'empreinte", async status => {
    const { db, calls } = fixture([{ id: "next", status, stamp: "now" }]);
    await expect(readForecastRefresh(db, scope, "now")).resolves.toEqual({ id: "next", status });
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(["002", scope.created_at, "original", scope.start, scope.label, 100, 18, 52]);
    expect(calls[0][0]).toContain("(created_at,id)>($2::timestamptz,$3::uuid)");
    expect(calls[0][0]).not.toMatch(/FOR UPDATE|INSERT|DELETE|UPDATE public/);
  });
  it("ne présente jamais un calcul périmé ou non vérifiable comme actualisé", async () => {
    for (const stamp of [null, "old"]) {
      const { db } = fixture([{ id: "next", status: "READY", stamp }]);
      expect(await readForecastRefresh(db, scope, "now")).toBeUndefined();
    }
    const { db, query } = fixture([]);
    expect(await readForecastRefresh(db, scope, "now")).toBeUndefined();
    query.mockRejectedValueOnce(new Error("unavailable"));
    expect(await readForecastRefresh(db, scope, "now")).toBeUndefined();
  });
});
