import { pdfPageTexts } from "./helpers/pdf-text";
import { withArchivePdfPresentation } from "../shared/pdf/document-theme";
import { describe, expect, it, vi } from "vitest";
import { svcRenderAsbuiltPdf } from "../module/asbuilt/services/asbuilt-pdf.service";
import { renderPieceDocumentDossierPdf } from "../module/pieces-techniques/services/piece-document-dossier-pdf.service";
import { buildPayrollPdf } from "../module/temps-deplacements/services/temps-deplacements-exports";
import { statusReportToPdf } from "../module/project-office/services/project-office-status.service";

vi.mock("../config/database", () => ({ default: {
  query: () => { throw new Error("PDF fixtures must not access a database"); },
  connect: () => { throw new Error("PDF fixtures must not access a database"); },
} }));

const at = new Date("2026-10-19T10:00:00.000Z");
function pdf(bytes: Buffer, multiPage = false) {
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  expect(bytes.length).toBeGreaterThan(1000);
  if (multiPage) expect((bytes.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length).toBeGreaterThan(1);
}

describe("Secondary PDF families / immutable layout fixtures", () => {
  it.each(["module-v1", "module-v2"])("retains the evidence and masked names in %s", async charter => {
    const of = { of_numero: "OF-DEMO-24" };
    const unit = { qty: 6, unit: "u" };
    const delivery = { bon_livraison_numero: "BL-DEMO-22" };
    const date = at.toISOString();
    const preview = {
      lot: { lot_code: "LOT-DEMO-018", article_code: "BAG-022", article_designation: "Bague usinée", supplier_lot_code: "MAT-001" },
      personal_data_masked: true,
      ofs: [{ numero: of.of_numero, statut: "TERMINE", piece_code: "BAG-022" }],
      bon_livraisons: [{ numero: delivery.bon_livraison_numero, statut: "SHIPPED", reception_date_signature: date }],
      non_conformities: [{ reference: "NC-012", status: "CLOSED", severity: "LOW", due_date: date }],
      pack_versions: [{ version: 1, status: "GENERATED", generated_at: date, generated_by: { label: "Recette PDF" } }],
      checks: { open_non_conformities: 0, overdue_non_conformities: 0 },
      coverage_warnings: [{ level: "danger", message: "Vérifier le certificat du pied à coulisse." }],
      enrichment: {
        lot_status: { current: "LIBERE" },
        technical_versions: [{ ...of, indice: "C", plan_reference: "PLAN-042", snapshot_sha256: null }],
        consumed_lots: [{ ...of, ...unit, effective_at: date, article_code: "MAT-PI-11", supplier_lot_code: "MAT-001", lot_code: "L-MAT-012", status: "COMPENSATED" }],
        operations: [{ ...of, operators: ["OP-ANON-42"], designation: "Rectification", phase: 10, machine_code: "RECT-001", clocking_count: 2, real_minutes: 20, planned_minutes: 25 }],
        production_receipts: [{ ...of, created_at: date, qty_ok: 6, qty_scrap: 0, qty_rework: 1, quality_status: "OK" }],
        stock_movements: [{ ...unit, movement_type: "OUT", movement_no: "MV-042", status: "POSTED", effective_at: date }],
        controls: [{ reference: "CQ-025", control_type: "Contrôle final", verdict_computed: "PASS", control_date: date, plan_version: 3, plan_snapshot_sha256: null, qty_controlled: 6, qty_conforming: 6, unit: "u" }],
        measurements: [
          { characteristic: "Diamètre", tolerance_min: 7.98, tolerance_max: 8.02, measured_value: 8.01, unit: "mm", measured_at: date, result: "OK", instrument_code: "PIED-08", instrument_id: "8", certificate_valid_at_measure: false },
          { characteristic: "Longueur", tolerance_min: 19.9, tolerance_max: 20.1, measured_value: 20, unit: "mm", measured_at: date, result: "OK", instrument_code: "MIC-01", instrument_id: "1", certificate_number: "CERT-018", certificate_valid_at_measure: true },
        ],
        release_decisions: [{ ...unit, decision: "Contrôle", verdict: "OK", decided_at: date, derogation_code: "DER-041" }],
        derogations: [{ code: "DER-041", status: "CLOSED", consumed_qty: 1, max_qty: 1, unit: "u", valid_to: date }],
        allocations: [{ ...delivery, ...unit, designation: "Bague usinée", stock_movement_line_id: null }],
        delivery_proofs: [{ ...delivery, delivered_at: date, received_by_name: "Atelier démo", proof_type: "Signature" }],
      },
    } as unknown as Parameters<typeof svcRenderAsbuiltPdf>[0]["preview"];
    const bytes = await withArchivePdfPresentation("asbuilt", "dossier+" + charter, () =>
      svcRenderAsbuiltPdf({ preview, version: 2, generatedAt: at, signataireLabel: "Recette PDF", commentaire: "Échantillon fictif." })
    );
    const pages = pdfPageTexts(bytes);
    expect(pages.length).toBeGreaterThan(1);
    const text = pages.join(" ").normalize("NFD").replace(/[\u0300-\u036f\s]/g, "").toUpperCase();
    for (const token of ["OP-ANON-42", "PSEUDONYMISES", "PLAN-042", "L-MAT-012", "RECT-001", "MV-042",
      "CQ-025", "MIC-01", "CERT-018", "AUCUNCERTIFICATCONFORMEVALIDE", "DER-041", "BL-DEMO-22",
      "SANSMOUVEMENTDESORTIE", "NC-012", "GENERATED", "DEFINITIONFIGEENONDOCUMENTEE"]) {
      expect(text).toContain(token);
    }
  });

  it.each([1, 30])("as-built with %i linked OFs and coverage warnings", async count => {
    const preview = {
      lot: { lot_code: "LOT-STYLE-001", article_code: "PT-STYLE-001", article_designation: "Bague de démonstration", supplier_lot_code: null },
      ofs: Array.from({ length: count }, (_, i) => ({ numero: `OF-STYLE-${i + 1}`, statut: "TERMINE", piece_code: count > 1 ? "PT-STYLE-001 — Bague de démonstration avec définition technique figée et suivi des pièces usinées" : "PT-STYLE-001" })),
      bon_livraisons: [{ numero: "BL-STYLE-001", statut: "SHIPPED", reception_date_signature: null }],
      non_conformities: [], pack_versions: [],
      checks: { open_non_conformities: 0, overdue_non_conformities: 0 },
      coverage_warnings: [{ level: "danger", message: "Certificat fictif manquant." }, { level: "warning", message: "Périmètre de démonstration." }],
    } as Parameters<typeof svcRenderAsbuiltPdf>[0]["preview"];
    pdf(await svcRenderAsbuiltPdf({ preview, version: 1, generatedAt: at, signataireLabel: "Recette PDF", commentaire: null }), count > 1);
  });
  it.each([1, 20])("technical documentary dossier with %i slots", async count => {
    const dossier = {
      generated_at: at.toISOString(),
      piece: { code_piece: "PT-STYLE-001", designation: "Bague de démonstration", client_id: null, piece_critique: false },
      version: { indice: "A", statut: "PUBLIE", requirements_frozen_at: at.toISOString() },
      policy: { label: "Pièce standard", value: "STANDARD", frozen: true, diverged_from_client: true },
      policy_infrastructure_ready: true, not_required_reason: null,
      summary: { required_total: count, present_total: count, missing_total: 0, obsolete_total: 0, complete: true },
      slots: Array.from({ length: count }, (_, i) => ({ state: "PRESENT", document_type_label: `Plan de démonstration ${i + 1}`, required: true,
        state_detail: "Document applicable", reason_label: null,
        document: { original_name: `plan-style-${i + 1}.pdf`, mime_type: "application/pdf", created_at: at.toISOString() } })),
    } as unknown as Parameters<typeof renderPieceDocumentDossierPdf>[0]["dossier"];
    pdf(await renderPieceDocumentDossierPdf({ dossier, generatedBy: "Recette PDF", generatedAt: at }), count > 1);
  });
  it("payroll recap with two pages", async () => {
    pdf(await buildPayrollPdf({ periodStart: "2026-10-01", periodEnd: "2026-10-31" }, Array.from({ length: 60 }, (_, i) => ({
      matricule: `DEMO-${i + 1}`, name: "Démonstration", surname: "PDF", week_start: "2026-10-05", week_end: "2026-10-11",
      worked_minutes: 2400, contract_minutes: 2100, overtime_25_minutes: 300, overtime_50_minutes: 0, absence_minutes: 0,
    }))), true);
  });
  it("prints workshop durations on the payroll recap without changing the CSV units", async () => {
    const bytes = await buildPayrollPdf({ periodStart: "2026-10-01", periodEnd: "2026-10-31" }, [{
      matricule: "DEMO-01", name: "Essai", surname: "Équipe", week_start: "2026-10-05", week_end: "2026-10-11",
      worked_minutes: 90, contract_minutes: 48, overtime_25_minutes: 15, overtime_50_minutes: 30, absence_minutes: 0,
    }]);
    const text = pdfPageTexts(bytes).join("").replace(/\s+/g, "");
    for (const label of ["1h30min", "48min", "15min", "30min"]) expect(text).toContain(label);
    expect(text).not.toContain("1.50");
  });
  it("project status with empty and populated sections", async () => {
    const report = {
      generated_at: at.toISOString(), project: { name: "Démonstration PDF", code: "PDF-STYLE", status: "ACTIVE" }, health: "GREEN",
      stats: { wp_total: 3, wp_open: 2, wp_late: 1, wp_blocked: 0, wp_done: 1, risks_open: 0, actions_open: 1 },
      late_work_packages: [{ code: "WP-01", title: "Vérifier les impressions", due_date: "2026-10-18" }],
      milestones: [{ name: "Validation des documents", due_date: "2026-10-20", status: "PLANNED" }],
      risks_open: [], actions_open: [{ title: "Comparer les coordonnées", source_type: "AUDIT", status: "OPEN" }], recent_activity: [],
    } as unknown as Parameters<typeof statusReportToPdf>[0];
    pdf(await statusReportToPdf(report));
  });
});
