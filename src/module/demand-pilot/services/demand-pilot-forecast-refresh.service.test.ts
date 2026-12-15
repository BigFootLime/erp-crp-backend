import { beforeEach, describe, expect, it, vi } from "vitest";
import { processDemandMaterialization } from "./demand-pilot-materialization.service";
import { HttpError } from "../../../utils/httpError";

const { query, release, save, refresh, control } = vi.hoisted(() => ({
  query: vi.fn(), release: vi.fn(), save: vi.fn(), refresh: vi.fn(), control: vi.fn(),
}));
vi.mock("../../../config/database", () => ({
  default: { connect: async () => ({ query, release }), query: control },
}));
vi.mock("../../client/services/client-contract-forecast.service", () => ({ executeClientForecastCommandTx: save }));
vi.mock("../../planning/repository/industrial-forecast-refresh.repository", () => ({ refreshMaterializedForecastsTx: refresh }));
vi.mock("../../affaire/repository/delivery-promises.repository", () => ({ reviseDeliveryPromises: vi.fn() }));

const tx = { query, release };
type Context = {
  moved?: boolean; oldQuantity?: number; newQuantity?: number; converted?: number;
  skipClaim?: boolean; hasPredecessor?: boolean; superseded?: boolean;
};
function materialization(options: Context = {}) {
  const { moved, oldQuantity = 14, newQuantity = 11, converted = 0, skipClaim, hasPredecessor = true, superseded } = options;
  const target = moved ? "2027-08-23" : "2027-07-23";
  query.mockImplementation(async (sql: string, values: unknown[] = []) => {
    const rows = (...r: unknown[]) => ({ rows: r, rowCount: r.length });
    if (sql.includes("SET status='PROCESSING'")) return skipClaim ? rows() : rows({ requested_by_user_id: 17 });
    if (sql.includes("SELECT r.client_id,r.kind")) return rows({
      client_id: "002", kind: "FORECAST", status: "ACCEPTED_PENDING_MATERIALIZATION",
      contract_id: "contract", contract_line_id: "line", need_date: target,
    });
    if (sql.startsWith("SELECT 1 FROM public.demand_pilot_revisions n WHERE")) return superseded ? rows({}) : rows();
    if (sql.includes("SELECT version FROM public.client_contracts")) return rows({ version: 3 });
    if (sql.includes("SELECT COALESCE(p.accepted_need_date")) return hasPredecessor ? rows({ due: "2027-07-09" }) : rows();
    if (sql.includes("AS revision_ids")) {
      const current = values[1] === target.slice(0, 7) + "-01";
      return rows({
        quantity: current ? String(newQuantity) : "0", has_total: true, has_remaining: false,
        delivery_due: current ? target : null, revision_ids: current ? ["revision"] : [],
      });
    }
    if (sql.includes("FROM public.client_contract_forecasts f JOIN")) {
      if (!oldQuantity || values[2] !== "2027-07-01") return rows();
      return rows({ version: 1, status: "ACTIVE", managed: true,
        converted: String(converted), remaining: String(oldQuantity - converted), delivery_due: "2027-07-09" });
    }
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory|INSERT|UPDATE)/.test(sql)) return rows();
    throw new Error("unexpected query " + sql.slice(0, 40));
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  save.mockResolvedValue({ result: { forecast: { id: "forecast" } }, replayed: false });
});

describe("PC-33, inscription après matérialisation effective de la révision", () => {
  it("DP03 passe de 14 le 9 à 11 le 23 juillet, garde le contrat de réponse et attend la matérialisation", async () => {
    materialization();
    expect(await processDemandMaterialization("revision")).toEqual({
      materialized: true, months: [{ month: "2027-07", forecast_id: "forecast", quantity: 11, revision_ids: ["revision"] }],
    });
    expect(save.mock.calls[0][3]).toMatchObject({ month: "2027-07", quantity: 11, delivery_due: "2027-07-23" });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(tx, "002", 17, ["2027-07"]);
    const queries = query.mock.calls.map(([sql]) => sql);
    const done = queries.findIndex(q => q.startsWith("UPDATE public.demand_pilot_revisions SET status='MATERIALIZED'"));
    expect(done).toBeGreaterThan(0);
    expect(query.mock.invocationCallOrder[done]).toBeLessThan(refresh.mock.invocationCallOrder[0]);
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[queries.indexOf("COMMIT")]);
    expect(control).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("retient ancien et nouveau mois sur un déplacement, avec un seul passage en file", async () => {
    materialization({ moved: true });
    await processDemandMaterialization("revision");
    expect(save.mock.calls.map(c => c[3].quantity)).toEqual([0, 11]);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(tx, "002", 17, ["2027-07", "2027-08"]);
  });

  it("ne transmet pas un ancien mois inexistant, ni une estimation intégralement convertie", async () => {
    materialization({ moved: true, oldQuantity: 0 });
    await processDemandMaterialization("revision");
    expect(refresh).toHaveBeenCalledExactlyOnceWith(tx, "002", 17, ["2027-08"]);
    refresh.mockClear();
    materialization({ oldQuantity: 11, newQuantity: 11, converted: 11 });
    await processDemandMaterialization("absorbed");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("ne signale aucun mois sur le rejeu de la même clé, ni une reprise d'un traitement déjà fait", async () => {
    materialization();
    save.mockResolvedValue({ result: { forecast: { id: "existing" } }, replayed: true });
    await processDemandMaterialization("replayed");
    expect(refresh).not.toHaveBeenCalled();
    refresh.mockClear();
    materialization({ skipClaim: true });
    expect(await processDemandMaterialization("replayed")).toEqual({ skipped: true });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("aucune inscription sur échec en deuxième mois, rollback et revue ADV conservés", async () => {
    materialization({ moved: true });
    save.mockResolvedValueOnce({ result: { forecast: { id: "old" } }, replayed: false })
      .mockRejectedValueOnce(new HttpError(409, "CLIENT_FORECAST_CONTRACT_CHANGED", "Version modifiée"));
    await expect(processDemandMaterialization("revision")).rejects.toMatchObject({ code: "CLIENT_FORECAST_CONTRACT_CHANGED" });
    expect(refresh).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
    expect(control.mock.calls[0][0]).toContain("SET status='REVIEW'");
  });

  it("aucune inscription lorsqu'une révision a déjà remplacé la demande traitée", async () => {
    materialization({ superseded: true });
    await expect(processDemandMaterialization("revision")).rejects.toMatchObject({ code: "DEMAND_PILOT_SUPERSEDED" });
    expect(save).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});
