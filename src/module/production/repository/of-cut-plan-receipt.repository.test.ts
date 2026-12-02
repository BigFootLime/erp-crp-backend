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

it("identifie une réception déjà comptabilisée pour un besoin OF non matérialisé, sans prendre celle d’un autre OF", async () => {
  const receipt = { lotId:"MP-8007",receiptId:"reception",portionId:null,purchaseNeedId:"allocation" };
  const allocation = { id:"allocation", of_id:15, need_type:"OF_MATERIAL", source_ref:"matiere",
    material_need_id:null, line_article_id:"7075", line_unit:"mm", assigned:2990,
    receipt_offset:null, transferred:0, kept_separate:false };
  const tx = { query: vi.fn(async (sql: string) => {
    if (sql.includes('AS "lotId"')) return { rows:[receipt] };
    if (sql.includes("AS receipt_start")) return { rows:[{ qty:9060,line_id:"ligne",article_id:"7075",
      lot_id:receipt.lotId,unite:"mm",movement_status:"POSTED",dst_magasin_id:"magasin",dst_emplacement_id:"1",receipt_start:0 }] };
    if (sql.includes("AS receipt_offset")) return { rows:[allocation] };
    if (sql.includes("sum(r.qty_reserved)")) return { rows:[{qty:0}] };
    throw new Error("Requête inattendue dans la recette du plan de coupe");
  }) };
  const scope = { ofId:15,sourceRef:"matiere",articleId:"7075",unit:"MM" };
  expect(await readPostedCutReceipts(tx as never,["allocation"])).toEqual([]);
  expect(await readPostedCutReceipts(tx as never,["allocation"],new Map([["allocation",scope]]))).toEqual([
    {...receipt,quantityMm:2990},
  ]);
  for (const wrongScope of [{...scope,ofId:16},{...scope,sourceRef:"autre"},{...scope,articleId:"304L"},{...scope,unit:"BARRE"}]) {
    expect(await readPostedCutReceipts(tx as never,["allocation"],new Map([["allocation",wrongScope]]))).toEqual([]);
  }
});
