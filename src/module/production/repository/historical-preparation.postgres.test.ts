import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pool from "../../../config/database";
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture";
import { sourceHash } from "../domain/preparation-rules";
import { evaluateOfPreparation } from "./production-preparation.repository";
import type { DbQueryer } from "./of-versioning.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_E2E_MANAGED_STACK === "1" && process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" &&
  url.hostname === "127.0.0.1" && url.port === process.env.CERP_E2E_DB_PORT &&
  url.username === "cerp_e2e" && url.pathname === "/cerp_test";

// Supply earlier snapshots only at the read boundary. In particular these
// cases must never overwrite a signed product definition or its hash.
function historicalRead(snapshot: object): DbQueryer {
  return {
    query: async (sql: string, values?: unknown[]) => {
      const result = await pool.query(sql, values);
      if (sql.includes("o.technical_snapshot,o.technical_preparation")) {
        return { ...result, rows: result.rows.map(row => ({ ...row, technical_snapshot: snapshot,
          statut: "EN_COURS", technical_snapshot_sha256: "f".repeat(64), technical_readiness: "VALIDATED" })) };
      }
      return result;
    },
  } as DbQueryer;
}

describe.skipIf(!isolated)("Older OF preparation evidence", () => {
  afterAll(() => pool.end());

  it("uses the frozen routing and purchases when the nested record only contained purchases", async () => {
    const { ids } = await seedProductionWorkbenchFixture();
    const cut = { id: randomUUID(), phase: 10, tp: 0, tf_unit: 0.01, type_operation: "DECOUPE" };
    const purchase = { id: randomUUID(), article_id: randomUUID(), phase: 10, quantite: 1, type_achat: "MATIERE" };
    const snapshot = { operations: [cut], preparation_evidence: { purchases: [purchase] } };
    const original = JSON.stringify(snapshot);
    const result = await evaluateOfPreparation(historicalRead(snapshot), ids[0]);
    expect(result.sources.purchases).toEqual([purchase]);
    expect(result.sources.documents).toEqual([]);
    expect(result.sources.components).toEqual([]);
    expect(result.sources.operations).toEqual([cut]);
    expect(result.resource_preparation[0].label).toBe("Phase 10");
    expect(JSON.stringify(result.items)).not.toContain("undefined :");
    expect(result.ready).toBe(false);
    expect(result.of.technical_readiness).toBe("VALIDATED");
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it("honours explicit empty arrays, falls back to the same snapshot only and never invents a valid plan", async () => {
    const { ids } = await seedProductionWorkbenchFixture();
    const snapshot = { operations: [{ id: randomUUID(), phase: 30 }],
      documents: [{ id: randomUUID(), role: "PLAN_CLIENT" }], nomenclature: [{ id: randomUUID(), quantite: 1 }],
      preparation_evidence: { documents: [], operations: [], characteristics: null, purchases: null,
        components: null, quality_plan: { id: randomUUID() } } };
    const result = await evaluateOfPreparation(historicalRead(snapshot), ids[0]);
    expect(result.sources).toMatchObject({ documents: [], operations: [], purchases: [], characteristics: [],
      components: snapshot.nomenclature });
    expect(result.ready).toBe(false);
  });

  it("preserves complete evidence, including the existing shared hash", async () => {
    const { ids } = await seedProductionWorkbenchFixture();
    const initial = await evaluateOfPreparation(pool, ids[0]);
    const snapshot = { preparation_evidence: initial.sources, preparation_decisions: initial.decisions };
    const result = await evaluateOfPreparation(historicalRead(snapshot), ids[0]);
    expect(result.sources).toEqual(initial.sources);
    // An older frozen OF can legitimately use an earlier rules version than a new draft.
    expect(result.source_hash).toBe(sourceHash({ rules: result.rules_version,
      sources: initial.sources, decisions: initial.decisions }));
  });
});
