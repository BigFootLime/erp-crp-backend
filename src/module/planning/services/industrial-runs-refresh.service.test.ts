import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueIndustrialRun, industrialRunById } from "./industrial-runs.service";
import { readForecastStamp } from "../repository/industrial-forecast-freshness.repository";

const { query, release, policy } = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), policy: vi.fn() }));
vi.mock("../../../config/database", () => ({
  default: { connect: async () => ({ query, release }), query },
}));
vi.mock("../repository/industrial-policy.repository", () => ({ readIndustrialPolicy: policy }));
const input = { client_id: "002", start: "2026-12-15", label: "Plan", capacity_percent: 100, months: 18, weeks: 52 as const };
const queued = { ...input, status: "QUEUED", id: "new" };
const old = { ...input, status: "READY", id: "old", created_at: "2026-12-15 13:25:26+00" };
const before = { id: "f", version: 1, month: "2027-07-01", due: "2027-07-09", remaining: "14" };
const after = { ...before, version: 2, due: "2027-07-23", remaining: "11" };
const stamp = async (item: typeof before) =>
  readForecastStamp({ query: vi.fn().mockResolvedValue({ rows: [item] }) }, input);

beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue({ rows: [] });
});

describe("PC-33, demandes explicites et historique", () => {
  it("réutilise le même calcul encore en file et protège la sélection du client", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [queued] });
    expect(await enqueueIndustrialRun(input, 3)).toEqual(queued);
    expect(policy).toHaveBeenCalledWith({ query, release }, "002", true);
    expect(policy.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[1]);
    expect(query.mock.calls[1][0]).toContain("status='QUEUED'");
    expect(query.mock.calls[1][0]).toContain("LIMIT 1 FOR UPDATE");
    expect(query.mock.calls[1][1]).toEqual(["002", input.start, input.label, 100, 18, 52]);
    expect(query.mock.calls.map(c => c[0])).not.toContainEqual(expect.stringContaining("INSERT INTO"));
    expect(query).toHaveBeenCalledWith("COMMIT");
  });

  it("inscrit une nouvelle demande explicite s'il n'existe pas de calcul réutilisable", async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [queued] });
    expect(await enqueueIndustrialRun(input, 3)).toEqual(queued);
    expect(query.mock.calls[2][0]).toContain("INSERT INTO public.industrial_plan_runs");
    expect(query.mock.calls[2][1]).toEqual(["002", input.start, input.label, 100, 18, 52, 3]);
  });

  it("l'ancienne vue conserve son identité et ses chiffres, le lien pointe sur le nouveau calcul du même périmètre", async () => {
    const run = { ...old, result: { count: 14, sources: { client_forecast_stamp: await stamp(before) } } };
    query.mockResolvedValueOnce({ rows: [run] })
      .mockResolvedValueOnce({ rows: [after] }).mockResolvedValueOnce({ rows: [{ id: "new", status: "READY", stamp: await stamp(after) }] });
    expect(await industrialRunById("old")).toEqual({
      ...run, forecast_freshness: "CHANGED", forecast_refresh: { id: "new", status: "READY" },
    });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls.map(c => c[0]).join(" ")).not.toMatch(/INSERT|UPDATE|DELETE|stock_reserv|FOR SHARE/i);
  });

  it("une lecture déjà fraîche évite le coût de la comparaison des autres scénarios", async () => {
    const run = { ...old, result: { sources: { client_forecast_stamp: await stamp(after) } } };
    query.mockResolvedValueOnce({ rows: [run] }).mockResolvedValueOnce({ rows: [after] });
    expect(await industrialRunById("old")).toEqual({ ...run, forecast_freshness: "UNCHANGED" });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("ne transforme ni l'absence de preuve ni une ligne en attente en redirection", async () => {
    const run = { ...old, status: "VALIDATED", result: {} };
    query.mockResolvedValueOnce({ rows: [run] }).mockResolvedValueOnce({ rows: [queued] });
    expect(await industrialRunById("old")).toEqual({ ...run, forecast_freshness: "UNKNOWN" });
    expect(await industrialRunById("new")).toEqual(queued);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
