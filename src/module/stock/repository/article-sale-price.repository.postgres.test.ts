import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { applyOrderLineSalePriceTx } from "./article-sale-price.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated =
  process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_ORDER_PRICE_POSTGRES_TEST === "1" &&
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";

describe.skipIf(!isolated)("Prix de référence relu avant la sauvegarde", () => {
  it("refuse les décisions périmées, puis inscrit une seule modification après relecture", async () => {
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      const row = await tx.query<{ id: string }>(
        "SELECT id::text FROM public.articles ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"
      );
      const articleId = row.rows[0]!.id;
      const sourceId = randomUUID();
      const update = (price: number | null) => tx.query(
        "UPDATE public.articles SET sale_price_reference = $1 WHERE id = $2", [price, articleId]
      );
      const readPrice = async () => (await tx.query(
        "SELECT sale_price_reference::text AS price FROM public.articles WHERE id = $1", [articleId]
      )).rows[0].price;
      const history = async () => (await tx.query(
        `SELECT previous_price::text AS previous, new_price::text AS current, decision
         FROM public.article_sale_price_history WHERE article_id = $1 AND source_entity_id = $2`,
        [articleId, sourceId]
      )).rows;
      const apply = (expected: number, decision: "KEEP" | "OVERWRITE") => applyOrderLineSalePriceTx(tx, {
        article_id: articleId, proposed_price: 27.1235, expected_reference_price: expected, decision,
        source: "CUSTOMER_ORDER", source_entity_type: "COMMANDE", source_entity_id: sourceId,
        actor_user_id: null, line_index: 0,
      });
      await update(27.1234);
      const reviewed = Number(await readPrice());
      await update(27.1236);
      await expect(apply(reviewed, "OVERWRITE")).rejects.toMatchObject({ code: "ARTICLE_SALE_PRICE_CHANGED" });
      expect(await readPrice()).toBe("27.1236");
      await update(null);
      for (const decision of ["OVERWRITE", "KEEP"] as const) {
        await expect(apply(reviewed, decision)).rejects.toMatchObject({ code: "ARTICLE_SALE_PRICE_CHANGED" });
      }
      expect(await readPrice()).toBeNull();
      expect(await history()).toEqual([]);
      await update(35.6789);
      const refreshed = Number(await readPrice());
      await apply(refreshed, "OVERWRITE");
      await apply(refreshed, "KEEP");
      expect(await readPrice()).toBe("27.1235");
      expect(await history()).toEqual([{ previous: "35.6789", current: "27.1235", decision: "OVERWRITE" }]);
    } finally {
      try { await tx.query("ROLLBACK"); } finally { tx.release(); }
    }
  });
});
