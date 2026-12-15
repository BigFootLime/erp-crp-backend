import { beforeEach, describe, expect, it, vi } from "vitest";
import { readHistoricalPackagingProposal } from "./stock-historical-packaging.repository";
import { readFinishedPackaging } from "./finished-packaging.repository";

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock("../../../config/database", () => ({ default: { connect: async () => db, query: db.query } }));
vi.mock("./stock-article-lifecycle.repository", () => ({ normalizedArticleCategorySql: () => "a.article_category" }));
vi.mock("../../production/domain/of-material", () => ({}));
vi.mock("../../qualite/repository/quality-operational-gate.repository", () => ({}));
vi.mock("../../identification/identification.repository", () => ({}));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({}));
vi.mock("../../identification/domain/identification", () => ({}));

const version = "d117185d-bedb-4bf1-9af7-07f933434a34";
const policy = { mode: "LOT", lotSize: 10 };
const proof = { quantity: 26, portions: [9, 10, 7], technical_version_id: version };
const lot = { id: "lot", label: "LOT-OLD", scope: "OLD", physical: 5, lotStatus: "QUARANTAINE" };

beforeEach(() => { vi.resetAllMocks(); });

describe("suggestion du conditionnement des produits finis OLD", () => {
  it("prend la phase d’emballage de la version déjà applicable et conserve le reliquat", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ unit: "u", version_id: version, policy }] });
    expect(await readHistoricalPackagingProposal("article", 26)).toEqual({
      technical_version_id: version, policy, source: "APPLICABLE", portions: [10, 10, 6],
    });
    const [sql, ids] = db.query.mock.calls[0];
    expect(ids).toEqual(["article"]);
    expect(sql).toContain("pv.statut='APPLICABLE'");
    expect(sql).toContain("pv.date_effet<=CURRENT_DATE");
    expect(sql).toContain("g.piece_technique_version_id=v.id AND g.is_current AND g.statut='APPLICABLE'");
    expect(sql).toContain("op.piece_technique_id=a.piece_technique_id AND op.type_operation='EMBALLAGE'");
    expect(sql).not.toMatch(/INSERT|UPDATE|DELETE/i);
    expect(db.query).toHaveBeenCalledOnce();
  });
  it("permet une saisie sans PT publiée, avec unité canonique pièce", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ unit: "PCS", version_id: null, policy: null }] });
    expect(await readHistoricalPackagingProposal("article", 3)).toEqual({
      technical_version_id: null, policy: null, source: "MANUAL", portions: [3],
    });
  });
  it("écarte un produit hors périmètre et une unité en mm", async () => {
    db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ unit: "mm", version_id: version, policy }] });
    await expect(readHistoricalPackagingProposal("article", 5)).rejects.toMatchObject({ code: "PF_ARTICLE_NOT_FOUND" });
    await expect(readHistoricalPackagingProposal("article", 5)).rejects.toMatchObject({ code: "PF_BAG_UNIT_REQUIRED" });
  });
});

function reading(proofs: unknown[], scope = "OLD") {
  db.query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM public.of_output_lots")) return { rows: [] };
    if (sql.includes("FROM public.lots l JOIN public.articles")) return { rows: [{ ...lot, scope }] };
    if (sql.includes("FROM public.finished_lot_packaging")) return { rows: [] };
    if (sql.includes("JOIN public.stock_command_receipts")) return { rows: proofs.map(value => ({ proof: value })) };
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    throw new Error(sql);
  });
  return readFinishedPackaging("lot");
}

describe("fiche lot et réimpression", () => {
  it("sépare le statut réel et le solde d’aujourd’hui des sachets certifiés à l’ouverture", async () => {
    const result = await reading([proof]);
    expect(result).toMatchObject({ lot, source: null, records: [], remaining: 0, finished_packaging: proof });
    const [sql, params] = db.query.mock.calls.find(([stmt]) => stmt.includes("JOIN public.stock_command_receipts"))!;
    expect(params).toEqual(["lot"]);
    for (const predicate of ["ml.lot_id=$1::uuid", "l.source_scope='OLD'", "m.article_id=ml.article_id", "m.qty=ml.qty",
      "m.source_document_type='CERP_HISTORICAL_OPENING'", "c.resource_id=m.id::text", "c.correlation_id=m.correlation_id",
      "c.request_payload#>>'{historical_import,kind}'='PF'", "c.result_payload->>'lot_id'=ml.lot_id::text",
      "c.result_payload#>'{finished_packaging,quantity}'=to_jsonb(ml.qty)", "c.request_payload#>'{historical_import,finished_bags}'"])
      expect(sql).toContain(predicate);
    expect(db.query).toHaveBeenCalledWith("COMMIT");
    expect(db.release).toHaveBeenCalledOnce();
  });
  it("ne reconstruit rien pour les anciens imports ni pour les lots NEW", async () => {
    expect(await reading([])).not.toHaveProperty("finished_packaging");
    db.query.mockClear();
    expect(await reading([proof], "NEW")).not.toHaveProperty("finished_packaging");
    expect(db.query.mock.calls.some(([sql]) => sql.includes("stock_command_receipts"))).toBe(false);
  });
  it.each([[{ ...proof, portions: [1] }], [proof, proof]])("refuse une preuve incohérente ou ambiguë %#", async (...rows) => {
    await expect(reading(rows)).rejects.toMatchObject({ code: "PF_BAG_EVIDENCE_INVALID" });
    expect(db.query).toHaveBeenCalledWith("ROLLBACK");
  });
});
