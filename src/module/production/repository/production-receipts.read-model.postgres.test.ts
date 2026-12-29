import { afterAll, describe, expect, it } from "vitest";
import { receiptStillIntactSql } from "./receipt-print-safety";
import pool from "../../../config/database";
import { repoGetOfTraceability } from "./production-receipts.read-model.repository";

const managed = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";

describe.skipIf(!managed)("Traçabilité du stock de l’OF sur PostgreSQL isolé", () => {
  afterAll(() => pool.end());

  it("retourne deux listes vides avant la première entrée", async () => {
    const trace = await repoGetOfTraceability({ of_id: 2147483647 });
    expect(trace).toEqual({ output_lots: [], receipts: [] });
  });
  it.each(["uuid", "text"] as const)("reconnaît le rangement interne avec une référence %s et rejette une sortie seule", async type => {
    // PostgreSQL uses uuid in the original stock schema, text in the fresh fixture.
    const intact = receiptStillIntactSql("m", "l")
      .replace(/public\.stock_movements/g, "moves")
      .replace(/public\.stock_batches/g, "batches")
      .replace(/public\.stock_movement_lines/g, "lines");
    const result = await pool.query(`
      WITH keys AS (SELECT gen_random_uuid() AS route),
      moves AS (
        SELECT id, movement_type, doc_type, doc_id::${type}, 1 AS correlation_id,
          'POSTED' AS status, now() AS posted_at, 10 AS qty, 1 AS article_id, NULL::uuid AS reversal_of_id
        FROM keys, LATERAL (VALUES
          (gen_random_uuid(),'IN','OF',NULL::uuid),
          (route,'TRANSFER','STOCK_TRANSFER_INTERNAL',NULL::uuid),
          (gen_random_uuid(),'OUT','STOCK_TRANSFER_INTERNAL',route),
          (gen_random_uuid(),'IN','STOCK_TRANSFER_INTERNAL',route)
        ) ledger(id,movement_type,doc_type,doc_id)
      ),
      batches AS (SELECT 1 AS lot_id, 10 AS qty_total),
      lines AS (SELECT id AS movement_id, 1 AS line_no, 1 AS lot_id, article_id, qty, 'pc' AS unite,
          1 AS src_emplacement_id, 2 AS dst_emplacement_id, 1 AS src_magasin_id, 2 AS dst_magasin_id FROM moves),
      missing_leg AS (SELECT * FROM moves WHERE NOT (movement_type='IN' AND doc_type='STOCK_TRANSFER_INTERNAL'))
      SELECT ${intact} AS printable, ${intact.replace(/\bmoves\b/g, "missing_leg")} AS incomplete
      FROM moves m, (SELECT 1 AS id) l WHERE m.doc_type='OF'
    `);
    expect(result.rows).toEqual([{ printable: true, incomplete: false }]);
  });
});
