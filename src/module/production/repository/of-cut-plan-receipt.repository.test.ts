import { expect, it, vi } from "vitest";
import { readPostedCutReceipts } from "./of-cut-plan-receipt.repository";

it("propose seulement les 2 990 mm de la réception affectée à cet OF", async () => {
  const receiptRows = [
    { lotId: "premier", receiptId: "premiere-reception", portionId: null, purchaseNeedId: "allocation" },
    { lotId: "deuxieme", receiptId: "seconde-reception", portionId: null, purchaseNeedId: "allocation" },
  ];
  const tx = {
    query: vi.fn(async (sql: string, args: string[]) => {
      if (sql.includes('AS "lotId"')) return { rows: receiptRows };
      if (sql.includes("AS receipt_start")) {
        const first = args[0] === "premiere-reception";
        return { rows: [{ qty: 3020, line_id: "ligne", article_id: "article",
          lot_id: first ? "premier" : "deuxieme", unite: "MM", movement_status: "POSTED",
          dst_magasin_id: "magasin", dst_emplacement_id: "1", receipt_start: first ? 0 : 3020 }] };
      }
      if (sql.includes("AS receipt_offset")) return { rows: [
        { id: "autre-of", assigned: 3020, receipt_offset: null },
        { id: "allocation", assigned: 2990, receipt_offset: null, transferred: 0,
          material_need_id: "besoin", article_id: "article", kept_separate: false, unit: "MM" },
      ] };
      if (sql.includes("sum(r.qty_reserved)")) return { rows: [{ qty: 0 }] };
      throw new Error("Requête inattendue dans la recette du plan de coupe");
    }),
  };
  await expect(readPostedCutReceipts(tx as never, ["allocation"])).resolves.toEqual([
    { ...receiptRows[1], quantityMm: 2990 },
  ]);
  expect(tx.query.mock.calls.filter(([sql]) => sql.includes("AS receipt_offset"))).toHaveLength(1);
});
