import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { bindSubcontractIssueAutocontrol } from "./subcontract-autocontrol.repository";
import { readSubcontractReturnSources } from "./subcontract-return-proof.repository";
import { bindReceiptSubcontractTx } from "../receptions/repository/receipt-subcontract.repository";
import { getSubcontractCreationOptions } from "./subcontract-flow.service";
import { issueLineOptionsSql, issueOfficialEvidenceSql } from "./subcontract-creation-options.sql";
const f = vi.hoisted(() => ({ pool: vi.fn(), lots: vi.fn(), check: vi.fn(), planned: vi.fn(), event: vi.fn(), docs: vi.fn() }));
vi.mock("../../config/database", () => ({ default: { query: f.pool } }));
vi.mock("../qualite/repository/quality-360.repository", () => ({
  hasFrozenMachiningAutocontrolPlan: f.planned, readMachiningAutocontrolLots: f.lots, recordSubcontractIssueAutocontrol: f.check,
}));
vi.mock("../commande-fournisseur/repository/subcontract-purchase.repository", () => ({
  readSubcontractPredecessorsTx: async () => [{ id: "mill" }],
}));
vi.mock("../production/repository/consumable-command.repository", () => ({}));
vi.mock("../receptions/repository/receipt-processing.repository", () => ({ processingEvent: f.event }));
vi.mock("../receptions/repository/receipt-subcontract-documents", () => ({ assertTreatmentReceiptDocuments: f.docs }));
vi.mock("../planning/repository/planning-command.repository", () => ({}));
vi.mock("./subcontract-operation-completion.repository", () => ({}));
vi.mock("./subcontract-flow.repository", () => ({}));
vi.mock("./subcontract-audit.repository", () => ({}));

const body = { ofId: 7, operationId: "op", issueId: "issue", lotId: null, materialOriginId: null, wipPredecessorId: "mill", quantity: 3, unit: "U" };
const actor = { user_id: 9 } as Parameters<typeof bindSubcontractIssueAutocontrol>[2];
const route = [{ id: "op", kind: "SOUS_TRAITANCE" }, { id: "mill", kind: "FRAISAGE" }];
function fixture() {
  const query = vi.fn().mockResolvedValueOnce({ rows: route }).mockResolvedValue({ rows: [] });
  f.planned.mockResolvedValue(true);
  f.lots.mockResolvedValue([]);
  f.check.mockReset();
  return { query, tx: { query } as unknown as PoolClient };
}

describe("preuves de départ de l’encours", () => {
  it("exige l’autocontrôle lié à l’usinage, sans usurper un numéro de lot", async () => {
    const { query, tx } = fixture();
    await bindSubcontractIssueAutocontrol(tx, body, actor);
    const scope = query.mock.calls[1][1];
    expect(JSON.parse(scope[5])).toMatchObject({ lotId: null, wipPredecessorId: "mill", proofScope: "REQUIRED",
      machiningOperationIds: ["mill"] });
    expect(scope[8]).toBe("mill");
    expect(f.check.mock.calls[0][1]).toMatchObject({ lotId: null, originLotId: null,
      unambiguousOfOrigin: true, checkedReturnLot: false, machiningPredecessors: ["mill"] });
  });
  it("refuse un contrôle hors opération ou la présence d’un lot matière", async () => {
    const { tx } = fixture();
    await expect(bindSubcontractIssueAutocontrol(tx, { ...body, wipPredecessorId: "other" }, actor))
      .rejects.toMatchObject({ code: "SUBCONTRACT_WIP_PREDECESSOR" });
    const another = fixture();
    f.lots.mockResolvedValue([{ id: "mp" }]);
    await expect(bindSubcontractIssueAutocontrol(another.tx, body, actor))
      .rejects.toMatchObject({ code: "SUBCONTRACT_AUTOCONTROL_LOT_UNVERIFIED" });
    expect(f.check).not.toHaveBeenCalled();
  });
  it("lit les preuves sur l’identifiant du départ et le prédécesseur, contrôle manquant bloquant", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ proofScope: "REQUIRED", requiredOperations: ["mill"],
      proofs: [], issueId: "issue", wipPredecessorId: "mill", lotCode: "Encours OF-7 · phase 20" }] });
    const [proof] = await readSubcontractReturnSources({ query } as unknown as PoolClient, "line");
    expect(proof.proofStatus).toBe("MISSING");
    expect(query.mock.calls[0][0]).toContain("LEFT JOIN public.lots lot ON lot.id=issue.lot_id");
    expect(query.mock.calls[0][0].match(/IS NOT DISTINCT FROM issue.wip_predecessor_id::text/g)).toHaveLength(3);
  });
});

function receipt(lotId: string | null) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("AS is_treatment")) return { rows: [{ status: "OPEN", version: 1, unit: "U", qty: 2, lot_id: "tr", is_treatment: true }] };
    if (sql.includes(" AS tracked_return")) return { rows: [{ tracked_return: true, has_dispatch: true, line_id: "bcf-line" }] };
    if (sql.includes(" AS issue_event_id")) return { rows: [{ issue_event_id: "issue", unit: "U", package_id: "pack",
      lot_id: lotId, wip_predecessor_id: lotId ? null : "mill", available: 2, outstanding: 2 }] };
    if (sql.includes("INSERT INTO public.subcontract_work_package_ledger")) return { rows: [{ id: "return" }] };
    return { rows: [] };
  });
  const bind = (quantities: number[]) => bindReceiptSubcontractTx({ query } as unknown as PoolClient, "receipt", "line",
    { idempotencyKey: "test-key", expectedVersion: 1, origins: quantities.map(quantity => ({ issueEventId: "issue", quantity })) },
    { user_id: 9 } as Parameters<typeof bindReceiptSubcontractTx>[4]);
  return { bind, sql: () => query.mock.calls.map(([sql]) => sql).join(" ") };
}

describe("rattachement d’un retour physique", () => {
  it("conserve la véritable réception et l’origine WIP sans ajouter un parent de stock fictif", async () => {
    const f = receipt(null);
    await f.bind([2]);
    expect(f.sql()).toContain("INSERT INTO public.subcontract_work_package_ledger");
    expect(f.sql()).toContain("INSERT INTO public.reception_subcontract_origins");
    expect(f.sql()).not.toContain("INSERT INTO public.stock_lot_genealogy_edges");
  });
  it("préserve la généalogie de tous les anciens départs avec lot", async () => {
    const f = receipt("mp");
    await f.bind([2]);
    expect(f.sql()).toContain("INSERT INTO public.stock_lot_genealogy_edges");
  });
  it("refuse de doubler un même départ par deux ventilations", async () => {
    const f = receipt(null);
    await expect(f.bind([1, 1])).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_ORIGIN_INVALID" });
    expect(f.sql()).not.toContain("INSERT INTO");
  });
});

describe("préparation du dossier depuis la ligne fournisseur", () => {
  it("présélectionne uniquement la phase du même OF et la version applicable du BCF", async () => {
    f.pool.mockResolvedValueOnce({ rows: [
      { id: "l1", ofId: 7, quantity: 1, flatFeeMaxQty: 100, operationId: "op", evidenceDocumentId: "doc", evidenceLabel: "BCF · version 2" },
      { id: "l2", ofId: 8, operationId: "op", evidenceDocumentId: "doc", evidenceLabel: "BCF · version 2" },
      { id: "l3", ofId: 7, operationId: "old", evidenceDocumentId: "doc", evidenceLabel: "BCF · version 2" },
    ] }).mockResolvedValueOnce({ rows: [{ id: "op", ofId: 7 }] });
    const { lines } = await getSubcontractCreationOptions(7, "l1");
    expect(lines[0]).toMatchObject({ quantity: 1, flatFeeMaxQty: 100, operationId: "op", evidenceDocumentId: "doc", evidenceLabel: "BCF · version 2" });
    expect(lines[1]).toEqual({ id: "l2", ofId: 8 });
    expect(lines[2]).toEqual({ id: "l3", ofId: 7 });
    expect(f.pool.mock.calls[0]).toEqual([issueLineOptionsSql, [7, "l1"]]);
    for (const test of ["f.commande_id=cf.id", "f.version=cf.version_document", "doc.current_version_id=a.ged_version_id",
      "dv.status='APPLICABLE'", "a.document_kind='SUPPLIER_PURCHASE_ORDER'", "b.sha256=a.pdf_sha256",
      "saved->>'position'=l.position::text", "service->>'lineId' IS DISTINCT FROM l.id::text"]) expect(issueOfficialEvidenceSql).toContain(test);
  });
});
