import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pool from "../../../config/database";
import { transitionPlanningVersion, updateOperationOnRevision, type DbQueryer } from "./of-versioning.repository";
import { repoTransitionNc } from "../../qualite/repository/quality-360.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_E2E_MANAGED_STACK === "1" && process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" &&
  url.hostname === "127.0.0.1" && url.port === process.env.CERP_E2E_DB_PORT &&
  url.username === "cerp_e2e" && url.pathname === "/cerp_test";


describe.skipIf(!isolated)("PostgreSQL transition parameter contract", () => {
  afterAll(() => pool.end());
  it("uses the incoming operation values, leaving the frozen revision intact", async () => {
    const client = await pool.connect();
    const previous = randomUUID();
    const revisionId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE TEMP TABLE revision_test ON COMMIT DROP AS
        SELECT of_id,revision_id,phase,numero_programme,tp,tf_unit,qte,coef,
          temps_fabrication_planned,temps_total_planned,updated_at
        FROM public.of_operations WHERE false`);
      await client.query(`INSERT INTO revision_test(of_id,revision_id,phase,tp,tf_unit,qte,coef,temps_fabrication_planned,temps_total_planned)
        VALUES(7,$1,20,0.2,0.05,10,1,0.5,0.7),(7,$2,20,0.2,0.05,10,1,0.5,0.7)`, [previous, revisionId]);
      const tx = { query: (sql: string, args: unknown[]) =>
        client.query(sql.replace("public.of_operations", "pg_temp.revision_test"), args) } as DbQueryer;
      const keys = { ofId: 7, revisionId, phase: 20 };
      await updateOperationOnRevision(tx, { ...keys, programme: "P20", tempsUnitaire: 0.0375, preparation: 0.225, quantiteBase: 26, coefficient: 1 });
      const totals = async () => (await client.query(
        "SELECT temps_fabrication_planned::float8 AS made,temps_total_planned::float8 AS total FROM revision_test ORDER BY revision_id=$1", [revisionId]
      )).rows;
      expect(await totals()).toEqual([{ made: 0.5, total: 0.7 }, { made: 0.975, total: 1.2 }]);
      await updateOperationOnRevision(tx, { ...keys, coefficient: 2 });
      expect(await totals()).toEqual([{ made: 0.5, total: 0.7 }, { made: 1.95, total: 2.175 }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  it.each(["SOUMIS", "VALIDE", "REFUSE", "ACTIF", "SUPERSEDE"] as const)(
    "reaches the optimistic guard for %s", async nextStatut => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await expect(transitionPlanningVersion(client, {
          ofId: -1, versionId: randomUUID(), expectedStatut: "SOUMIS", nextStatut,
          userId: 1, comment: "Contrôle des paramètres SQL",
        })).rejects.toMatchObject({ code: "OF_PLANNING_CONFLICT" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  it.each([["DRAFT","OPEN"],["OPEN","ANALYSIS"],["OPEN","CANCELLED"],["VERIFICATION","CLOSED"],["CLOSED","OPEN"]] as const)(
    "binds an NC transition from %s to %s", async (from, target) => {
      const id = randomUUID();
      const version = "2026-01-01T00:00:00.000Z";
      const client = await pool.connect();
      const sentinel = new Error("statement checked, roll back");
      // Simulate only the prior state. PostgreSQL itself parses and binds the real UPDATE.
      const adapter = {
        release: () => client.release(),
        async query(text: string, values?: unknown[]) {
          if (text.includes("FROM public.non_conformity WHERE id") && text.includes("FOR UPDATE")) {
            return { rows: [{ id, status: from, updated_at: version, root_cause: "Essai", of_id: null }] };
          }
          if (text.includes("AS mandatory_capa")) {
            return { rows: [{ dispositions: 1, mandatory_capa: 0, verified_capa: 0, evidence: 1 }] };
          }
          const result = await client.query(text, values);
          if (/UPDATE\s+public\.non_conformity\s+SET status/.test(text)) throw sentinel;
          return result;
        },
      };
      const spy = vi.spyOn(pool,"connect").mockImplementation((async () => adapter) as unknown as typeof pool.connect);
      try {
        const input = {
          id, actor: { user_id: 1 },
          body: { expected_updated_at: version, target_status: target, reason: "Essai de paramètres" },
        } as Parameters<typeof repoTransitionNc>[0];
        await expect(repoTransitionNc(input)).rejects.toBe(sentinel);
      } finally {
        spy.mockRestore();
      }
    },
  );
});
