import { afterAll, describe, expect, it, vi } from "vitest";
import pool from "../../../config/database";
import { repoCommercialOverview } from "../../commercial-reliability/repository/commercial-reliability.repository";
import { listDepositImpacts } from "./notification-impact.repository";
import { listFirmPromises } from "../services/demand-pilot-firm-binding.service";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_E2E_MANAGED_STACK === "1" && process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" &&
  url.hostname === "127.0.0.1" && url.port === process.env.CERP_E2E_DB_PORT &&
  url.username === "cerp_e2e" && url.pathname === "/cerp_test";

// The bootstrap includes optional legacy fields that do not exist on live order headers.
// Use PostgreSQL to resolve every projected column, including predicates skipped at runtime.
describe.skipIf(!isolated)("commercial reads without fixture-only header columns", () => {
  afterAll(() => pool.end());
  const id = "00000000-0000-0000-0000-000000000000";
  for (const kind of ["binding", "notification", "overview"] as const) {
    it(`parses ${kind} without an order header status or creator`, async () => {
      const actual = pool.query.bind(pool);
      const columns = await pool.query<{ names: string }>(
        `SELECT string_agg(quote_ident(column_name), ',') AS names
           FROM information_schema.columns
          WHERE table_schema='public' AND table_name='commande_client'
            AND column_name NOT IN ('statut','date_livraison_prevue','created_by','updated_by','commentaires')`
      );
      const projection = "(SELECT " + columns.rows[0].names + " FROM public.commande_client)";
      let count = 0;
      const spy = vi.spyOn(pool, "query").mockImplementation(((text: string, values: unknown[]) => {
        const query = text.replace(/\bpublic\.commande_client\b/g, () => { count += 1; return projection; });
        return actual(query, values);
      }) as typeof pool.query);
      try {
        if (kind === "binding") {
          expect((await listFirmPromises({ revisionId: id, clientId: "NO-ORDER" })).items).toEqual([]);
        } else if (kind === "notification") {
          expect((await listDepositImpacts(-1, [id])).size).toBe(0);
        } else {
          await repoCommercialOverview({ from: "2026-01-01", to: "2026-12-31", limit: 10, currency: "EUR", commercial_id: 1 });
        }
        expect(count).toBeGreaterThan(0);
      } finally {
        spy.mockRestore();
      }
    });
  }
});
