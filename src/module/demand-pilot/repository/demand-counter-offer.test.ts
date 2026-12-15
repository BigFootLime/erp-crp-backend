import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { demandPreparationDate, resolveDemandDecisionDate } from "./demand-counter-offer";
import { decideDemand } from "./demand-pilot.repository";
import { decideBatch } from "../services/demand-batch-decision.service";
import { processAgreedCounterOffer } from "../services/demand-counter.worker";
import { simulateDemand } from "../services/demand-simulation.service";
import { prepareFirmDraft } from "../services/demand-pilot-firm-draft.service";
import type { FirmDraftInput } from "../validators/demand-pilot-firm-draft.validators";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), assess: vi.fn(), materialize: vi.fn(), draft: vi.fn(), plan: vi.fn(),
}));
vi.mock("../../../config/database", () => ({
  default: { query: mocks.query, connect: async () => ({ query: mocks.query, release: vi.fn() }) },
}));
vi.mock("./demand-ingest.repository", () => ({ lockDemandSite: vi.fn(), importDemand: vi.fn() }));
vi.mock("../../planning/repository/industrial-policy.repository", () => ({ readIndustrialPolicy: vi.fn() }));
vi.mock("../../planning/services/industrial-promise.service", () => ({ assessDemandStock: mocks.assess }));
vi.mock("../services/demand-pilot-materialization.service", () => ({ processDemandMaterialization: mocks.materialize }));
vi.mock("../../commande-client/repository/commande-client.repository", () => ({ repoCreateCommandeDraftTx: mocks.draft }));

vi.mock("../../planning/services/industrial-runs.service", () => ({
  industrialTx: (callback: (tx: {query: typeof mocks.query}) => unknown) => callback({ query: mocks.query }),
}));
vi.mock("../../planning/repository/industrial-input.repository", () => ({ readIndustrialInput: async () => ({ articles: [{ id: "article" }], demand: [] }) }));
vi.mock("../services/demand-scenario-input", () => ({ scenarioInput: async () => ({ quantity: "3.000", retained: [] }) }));
vi.mock("../../planning/domain/industrial-plan", () => ({ calculateIndustrialPlan: mocks.plan }));
vi.mock("../../planning/repository/planning-master-plan.repository", () => ({ readMasterPlanSourceTx: async () => ({ snapshot: { revision: 1 } }) }));
vi.mock("../../planning/repository/industrial-analysis.repository", () => ({ readIndustrialRouting: async () => [] }));
vi.mock("../../planning/domain/industrial-capacity", () => ({ placeIndustrialProposals: () => [] }));
vi.mock("../../planning/domain/industrial-exceptions", () => ({ industrialExceptions: () => [] }));

const requested = "2027-01-05", agreed = "2027-01-22";
const offer = { id: "p1", due_date: agreed, customer_message: "Report", status: "AGREED" };
const input = { id: "rev", clientId: "client", expectedVersion: 2, action: "ACCEPT" as const,
  actor: { userId: 7 }, idempotencyKey: "test" };
const fixture = () => ({
  id: input.id, client_id: input.clientId, revision_no: 2, external_site: "A", external_order_key: "T",
  article_id: "article", contract_id: null, quantity: "3", unit: "u", kind: "FIRM", status: "REVIEW", diff_type: "CHANGED",
  need_date: requested, counter_offer: { ...offer }, accepted_need_date: null,
});
let row = fixture();
let replay = false;
const updates = () => mocks.query.mock.calls.filter(([sql]) => sql.includes("SET status=$3,accepted_need_date"));
beforeEach(() => {
  vi.clearAllMocks();
  row = fixture();
  replay = false;
  mocks.assess.mockResolvedValue({ capacity_state: "PROVEN", cost_state: "PROVEN", scenario_code: "PHYSICAL_STOCK" });
  mocks.materialize.mockResolvedValue({});
  mocks.plan.mockReturnValue({ proposals: [], pdp: [], forecast_exposure_eur: 0 });
  mocks.query.mockImplementation(async (sql: string) => {
    const rows = (...list: unknown[]) => ({ rows: list, rowCount: list.length });
    if (sql.includes("SELECT o.id,o.revision_id")) return rows({ id: offer.id, revision_id: input.id, client_id: input.clientId, revision_no: 2, actor_id: 7, due_date: agreed });
    if (sql.includes("SELECT DISTINCT external_site") || sql.includes("SELECT external_site FROM")) return rows({ external_site: "A" });
    if (sql.includes("SELECT request_hash,revision_id") && replay)
      return rows({ revision_id: input.id, request_hash: createHash("sha256").update(JSON.stringify(input)).digest("hex") });
    if (sql.includes(" AS today FROM public.demand_pilot_revisions r")) return rows({ ...row, today: "2026-12-15" });
    if ((sql.includes("AS counter_offer") || sql.includes("AS firm_bound")) && sql.includes("public.demand_pilot_revisions r")) return rows(row);
    if (sql.includes("SELECT 1 FROM public.demand_pilot_revisions r WHERE r.id=")) return rows({ found: true });
    if (sql.includes("FROM public.clients WHERE client_id")) return rows({ client_id: input.clientId });
    return rows();
  });
});

describe("accord de date ADV et portail", () => {
  it.each(["AGREED", "CHECKED"])("réévalue la date convenue sans la perdre en état %s", async status => {
    row.counter_offer.status = status;
    await decideDemand(input);
    expect(mocks.assess).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ needDate: agreed, quantity: "3.000" }));
    expect(updates()[0][1][3]).toBe(agreed);
    expect(mocks.materialize).toHaveBeenCalledTimes(1);
    expect(row.need_date).toBe(requested);
    expect(demandPreparationDate(row)).toBe(agreed);
  });
  it("conserve l’accord en décision groupée", async () => {
    const result = await decideBatch({ client_id: input.clientId, action: "ACCEPT", revisions: [{ id: row.id, version: 2 }] }, 7, "lot");
    expect(result.results[0].status).not.toBe("EXCEPTION");
    expect(updates()[0][1][3]).toBe(agreed);
  });
  it("reprend la date de la proposition identifiée dans le traitement différé", async () => {
    await processAgreedCounterOffer();
    expect(updates()[0][1][3]).toBe(agreed);
  });
  it("écarte le traitement différé si le client a déjà accepté une autre proposition", async () => {
    row.counter_offer.id = "p2";
    await processAgreedCounterOffer();
    expect(mocks.assess).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(0);
  });
  it.each(["AGREED", "CHECKED"])("refuse l’ancienne date explicitement confirmée sous %s", async status => {
    row.counter_offer.status = status;
    await expect(decideDemand({ ...input, confirmedNeedDate: requested })).rejects.toMatchObject({ status: 409, code: "COUNTER_DATE_CHANGED" });
    expect(mocks.materialize).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(0);
  });
  it.each(["DECLINED", "SUPERSEDED"])("conserve le besoin initial en absence d’accord sous %s", async status => {
    row.counter_offer.status = status;
    await decideDemand(input);
    expect(updates()[0][1][3]).toBe(requested);
    expect(demandPreparationDate(row)).toBe(requested);
  });
  it("garde un dossier ouvert tant que le client n’a pas répondu", async () => {
    row.counter_offer.status = "OPEN";
    await expect(decideDemand(input)).rejects.toMatchObject({ code: "COUNTER_ANSWER_REQUIRED" });
    await expect(decideDemand({ ...input, confirmedNeedDate: agreed })).rejects.toMatchObject({ code: "COUNTER_ANSWER_REQUIRED" });
    expect(mocks.assess).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(0);
  });
  it.each(["capacity_state", "cost_state"])("maintient la preuve %s pour le ferme", async field => {
    mocks.assess.mockResolvedValue({ capacity_state: "PROVEN", cost_state: "PROVEN", [field]: "UNKNOWN" });
    await expect(decideDemand(input)).rejects.toMatchObject({ status: 409, code: "DEMAND_PILOT_EVIDENCE_REQUIRED" });
    expect(updates()).toHaveLength(0);
    expect(mocks.materialize).not.toHaveBeenCalled();
  });
  it("ne consomme pas une validation une seconde fois", async () => {
    replay = true;
    expect((await decideDemand(input)).replayed).toBe(true);
    expect(mocks.assess).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(0);
  });
  it("maintient le refus des versions périmées et des suppressions non confirmées", async () => {
    await expect(decideDemand({ ...input, expectedVersion: 1 })).rejects.toMatchObject({ code: "DEMAND_PILOT_STALE" });
    row.diff_type = "REMOVED";
    await expect(decideDemand(input)).rejects.toMatchObject({ code: "DEMAND_MISSING_REQUIRES_CONFIRMATION" });
    expect(updates()).toHaveLength(0);
  });
  it("ne modifie pas une nouvelle proposition explicite ou la date sans proposition", () => {
    expect(resolveDemandDecisionDate(row, { action: "COUNTER", confirmedNeedDate: "2027-02-01" }))
      .toEqual({ date: "2027-02-01", agreed: false });
    expect(resolveDemandDecisionDate({ ...row, counter_offer: null }, input)).toEqual({ date: requested, agreed: false });
    expect(demandPreparationDate({ ...row, counter_offer: null, accepted_need_date: agreed })).toBe(agreed);
  });
  it("garde la date convenue sur une prévision sans transformer la prévision en ferme", async () => {
    row.kind = "FORECAST";
    await decideDemand(input);
    expect(mocks.assess).not.toHaveBeenCalled();
    expect(updates()[0][1][3]).toBe(agreed);
  });
  it.each(["AGREED", "CHECKED"])("simule le stock et le PDP à la date convenue sous %s", async status => {
    row.counter_offer.status = status;
    const result = await simulateDemand(input.clientId, row.id);
    expect(mocks.assess.mock.calls[0][1].needDate).toBe(agreed);
    expect(mocks.plan.mock.calls[1][0].demand[0].due).toBe(agreed);
    expect(result.options).toContainEqual(expect.objectContaining({ code: "STOCK", date: agreed }));
    expect(updates()).toHaveLength(0);
  });
  it("transmet la date convenue au créateur de brouillon, avant toute écriture commerciale", async () => {
    const stop = new Error("Arrêt au créateur simulé");
    mocks.draft.mockRejectedValueOnce(stop);
    const draft: FirmDraftInput = {
      client_id: input.clientId, revision_ids: [row.id],
      lines: [{ revision_id: row.id, designation: "Recette", prix_unitaire_ht: 10, taux_tva: 20, remise_ligne: 0 }],
    };
    await expect(prepareFirmDraft(draft,7,"brouillon")).rejects.toBe(stop);
    expect(mocks.draft.mock.calls[0][1].lignes[0].delai_client).toBe(agreed);
  });
});
