import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import type { DbQueryer } from "./of-versioning.repository";
import { readOfDeliveryAffairs, OF_DOCUMENT_COMMERCIAL_SQL } from "./of-document-commercial.repository";
import { consolidationDueDate } from "./consolidation-date.sql";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_E2E_MANAGED_STACK === "1" && process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" &&
  url.hostname === "127.0.0.1" && url.port === process.env.CERP_E2E_DB_PORT &&
  url.username === "cerp_e2e" && url.pathname === "/cerp_test";

// The old e2e bootstrap declared a delivery date on the header. Real orders
// carry a date on each line. Even an OF without a customer must parse this SQL.
describe.skipIf(!isolated)("OF reads on a minimal sales order header", () => {
  afterAll(() => pool.end());

  for (const kind of ["delivery", "document", "consolidation"] as const) {
    it(`reads ${kind} without the legacy fixture-only delivery column`, async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`CREATE TEMP VIEW order_header_contract AS
          SELECT id,numero,code_client,client_id,order_type,ar_sent_at FROM public.commande_client`);
        const query = (sql: string, args: unknown[]) =>
          client.query(sql.replace(/public\.commande_client /g, "pg_temp.order_header_contract "), args);
        const absentId = -1;
        if (kind === "delivery") {
          expect(await readOfDeliveryAffairs({ query } as DbQueryer, absentId)).toEqual([]);
        } else if (kind === "document") {
          await query(OF_DOCUMENT_COMMERCIAL_SQL, [absentId]);
        } else {
          const result = await query(`SELECT ${consolidationDueDate("o")} AS due
            FROM public.ordres_fabrication o WHERE o.id=$1`, [absentId]);
          expect(result.rows).toHaveLength(0);
        }
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  }
});
