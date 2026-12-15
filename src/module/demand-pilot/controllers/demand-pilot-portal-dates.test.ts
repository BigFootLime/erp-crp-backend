import type { RequestHandler } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { get, getPortal, listPortal, responsePortal } from "./demand-pilot.controller";

const f = vi.hoisted(() => ({ query: vi.fn(), list: vi.fn(), get: vi.fn(), response: vi.fn(), stock: vi.fn() }));
vi.mock("../../../config/database", () => ({ default: { query: f.query } }));
vi.mock("../services/demand-pilot.service", () => ({ listDemand: f.list, getDemand: f.get, respondPortalDemand: f.response }));
vi.mock("../services/portal-crp-stock.service", () => ({ readPortalCrpStock: f.stock }));
vi.mock("../services/demand-preview.service", () => ({ qualifyDemandPreview: vi.fn() }));
vi.mock("../services/demand-pilot-firm-binding.service", () => ({ bindFirmDemand: vi.fn(), listFirmPromises: vi.fn() }));
vi.mock("../../demand-import/demand-import.adapter", () => ({ parseDemandImport: vi.fn(), parseDemandImportFile: vi.fn() }));

const row = {
  id: "revision", kind: "FIRM", status: "MATERIALIZED", need_date: "2027-01-05",
  accepted_need_date: "2027-01-11", external_site: "SITE", unit: "U", quantity: "3",
  client_id: "002", article_id: "article", materialization_ref: "promise:private",
  planner_evidence: { private: true }, commitment_status: "AR_ENGAGE",
};
const identity = { accountId: "account", clientId: "002" };
const request = {
  portalIdentity: identity, params: { id: row.id }, query: { client_id: "002" },
  body: { expected_version: 1, response: "ACKNOWLEDGE" },
  header: () => "00000000-0000-4000-8000-000000000221",
};
async function invoke(handler: RequestHandler) {
  const res = { json: vi.fn() }, next = vi.fn();
  await handler(request as unknown as Parameters<RequestHandler>[0], res as unknown as Parameters<RequestHandler>[1], next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
}
beforeEach(() => {
  vi.resetAllMocks();
  f.list.mockResolvedValue({ data: [row], pagination: { total: 1 } });
  f.get.mockResolvedValue(row);
  f.response.mockResolvedValue({ data: row, replayed: true });
  f.query.mockResolvedValue({ rows: [] });
  f.stock.mockResolvedValue(new Map([["article", { quantity: "2", unit: "U" }]]));
});
describe("dates visibles du portail Demandes", () => {
  it.each([
    ["liste", listPortal], ["détail", getPortal], ["réponse rejouée", responsePortal],
  ] as const)("la sortie %s masque toute date ADV sans preuve", async (_, handler) => {
    const response = await invoke(handler);
    const item = handler === listPortal ? response.data[0] : response.data;
    expect(item).toMatchObject({ status: "MATERIALIZED", need_date: "2027-01-05",
      accepted_need_date: null, commitment_status: "ENGAGEMENT_NON_DISPONIBLE" });
    expect(JSON.stringify(response)).not.toMatch(/2027-01-11|private|article_id|planner_evidence|materialization_ref/);
    expect(f.query).toHaveBeenCalledOnce();
    expect(f.query.mock.calls[0][1]).toEqual(["002", "account", ["revision"]]);
    if (handler === responsePortal) expect(response.replayed).toBe(true);
    else expect(item.crp_stock).toEqual({ quantity: "2", unit: "U" });
  });
  it("renvoie la date réellement engagée et préserve le besoin initial", async () => {
    f.query.mockResolvedValue({ rows: [{ revision_id: "revision", agreed_date: "2027-02-04" }] });
    const result = await invoke(getPortal);
    expect(result.data).toMatchObject({ need_date: row.need_date, accepted_need_date: "2027-02-04", commitment_status: "AR_ENGAGE" });
  });
  it("la réponse hors rejeu indique un fractionnement sans date unique", async () => {
    f.query.mockResolvedValue({ rows: [{ revision_id: "revision", agreed_date: null }] });
    f.response.mockResolvedValue({ data: row, replayed: false });
    expect(await invoke(responsePortal)).toMatchObject({ replayed: false,
      data: { accepted_need_date: null, commitment_status: "PROMESSE_FRACTIONNEE" } });
  });
  it("une prévision et la contre-proposition sont restituées sans statut d’AR", async () => {
    const counter_offer = { status: "OPEN", due_date: "2027-03-08" };
    f.list.mockResolvedValue({ data: [{ ...row, kind: "FORECAST" }, { ...row, status: "REVIEW", counter_offer }] });
    const result = await invoke(listPortal);
    for (const item of result.data) {
      expect(item.accepted_need_date).toBe(row.accepted_need_date);
      expect(item).not.toHaveProperty("commitment_status");
    }
    expect(result.data[1].counter_offer).toEqual(counter_offer);
    expect(f.query).not.toHaveBeenCalled();
  });
  it("la consultation interne ADV garde la décision initiale", async () => {
    expect((await invoke(get)).data.accepted_need_date).toBe(row.accepted_need_date);
    expect(f.query).not.toHaveBeenCalled();
  });
});
