import { pdfPageTexts } from "./helpers/pdf-text";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { renderFinishedPackagingLabels } from "../module/stock/services/finished-packaging-label-pdf";

const id = "10000000-0000-4000-8000-000000000022";
const lot = {
  articleCode: "ART-PL-8750-004-A", articleDesignation: "Support de capteur en aluminium usiné",
  label: "LOT-2026-0038", index: "A", internalVersion: 3, ofNumber: "OF-2026-000046", scope: "NEW",
};

describe("Étiquettes de conditionnement", () => {
  it("affiche une quantité globale longue en entier à côté du numéro de colis", async () => {
    const bytes = await renderFinishedPackagingLabels(id, lot, [Number.MAX_SAFE_INTEGER]);
    const pages = pdfPageTexts(bytes);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("9007199254740991 pièces");
    expect(pages[0]).toContain(lot.articleCode);
  });

  it.each([
    { name: "référence habituelle", label: lot },
    { name: "références longues", label: {
      ...lot, articleCode: "ART-PL-8750-004-XYZ-".repeat(3), articleDesignation: "Pièce de démonstration ".repeat(12),
      index: null, internalVersion: null, label: "LOT-2026-0038-".repeat(3), ofNumber: "OF-2026-000046-".repeat(3),
    } },
  ])("conserve un QR et une seule page 100 × 60 mm par colis · $name", async ({ label }) => {
    const bytes = await renderFinishedPackagingLabels(id, label, [20, 10, 1]);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(3);
    for (const page of pdf.getPages()) {
      expect(page.getWidth()).toBeCloseTo(283.46);
      expect(page.getHeight()).toBeCloseTo(170.08);
      expect(page.node.Resources()?.get(pdf.context.obj("XObject"))).toBeDefined();
    }
  });
});
