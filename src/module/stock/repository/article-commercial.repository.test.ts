import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { updateArticleSchema } from "../validators/stock.validators";
import { syncArticleCommercialTx } from "./article-commercial.repository";

const supplierUpdate = updateArticleSchema.parse({body:{
  expected_row_version: 3,
  supplier_conditions: [{supplier_id: "b012d23c-0a99-4874-811c-28b217c38345", prix_unitaire: 1, unite: "u"}],
}}).body;

function existingArticle(category = "traitement") {
  const query = vi.fn().mockResolvedValueOnce({rows: [{
    article_category: category, categories: ["traitement_surface"], commercial_scope: "CLIENTS",
    internal_reference: null, client_ids: ["001"], tool_id: null, consumption_mode: "UNIT",
  }]});
  return {query, tx: {query} as unknown as PoolClient};
}

describe("treatment supplier terms on an existing customer-linked finish", () => {
  it("preserves the historical customer association on a supplier-only update", async () => {
    const {tx,query} = existingArticle();
    await syncArticleCommercialTx(tx, "article", supplierUpdate, 1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain("FOR UPDATE");
  });
  it.each([{client_ids: ["001"]}, {commercial_scope: null}, {tool_id: 3}, {article_category:"traitement"}, {designation:"X"}])(
    "still rejects a mixed change %j", async change => {
      const {tx} = existingArticle();
      await expect(syncArticleCommercialTx(tx, "article", {...supplierUpdate, ...change}, 1))
        .rejects.toMatchObject({code:"ARTICLE_COMMERCIAL_NOT_APPLICABLE"});
    });
  it("does not grant a commercial scope on creation or to other categories", async () => {
    for (const [category, creating] of [["traitement", true], ["matiere", false]] as const) {
      const {tx} = existingArticle(category);
      await expect(syncArticleCommercialTx(tx, "article", supplierUpdate, 1, creating))
        .rejects.toMatchObject({code:"ARTICLE_COMMERCIAL_NOT_APPLICABLE"});
    }
  });
});
