import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pool from "../../../config/database";
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture";
import { capabilitiesForRole } from "../domain/traceability-policy";
import { repoSearchTraceability } from "./traceability-search.repository";

const managed = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";

describe.skipIf(!managed)("Recherche d’un OF terminé sur PostgreSQL isolé", () => {
  const caps = capabilitiesForRole("Admin", true);
  let id: string;
  let numero: string;
  beforeAll(async () => {
    const f = await seedProductionWorkbenchFixture();
    // An imported, completed OF. The database key deliberately differs from its business number.
    const year = (await pool.query(`
      SELECT y FROM generate_series(2026, 2900) AS y
      WHERE NOT EXISTS (SELECT 1 FROM public.ordres_fabrication WHERE numero IN (
        'OF-'||y||'-000157','OF-'||(y-1)||'-000157','OF-'||y||'-001570'))
      ORDER BY y LIMIT 1
    `)).rows[0].y;
    numero = `OF-${year}-000157`;
    const create = async (numero: string) => {
      const snapshot = JSON.stringify({ numero, piece_technique_version_id:f.version });
      const sha = createHash("sha256").update(snapshot).digest("hex");
      const result = await pool.query(`
        WITH inserted AS (
          INSERT INTO public.ordres_fabrication(numero, client_id, article_id, piece_technique_id, piece_technique_version_id,
            quantite_lancee, quantite_bonne, statut, technical_readiness, technical_snapshot, technical_snapshot_sha256,
            technical_snapshot_at, created_by)
          SELECT $2, client_id, article_id, piece_technique_id, $3::uuid, 10, 10, 'TERMINE', 'VALIDATED', $4::jsonb, $5, now(), created_by
          FROM public.ordres_fabrication WHERE id=$1 RETURNING id,created_by
        )
        INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
        SELECT id,$3::uuid,$4::jsonb,$5,created_by FROM inserted RETURNING of_id::text AS id`,
        [f.ids[0], numero, f.version, snapshot, sha]);
      return result.rows[0].id;
    };
    id = await create(numero);
    await create(`OF-${year - 1}-000157`);
    await create(`OF-${year}-001570`);
  });
  afterAll(() => pool.end());

  it.each(["157", "OF-157", "of 157", "000157", "complet"])("retrouve le numéro métier %s", async term => {
    const result = await repoSearchTraceability({ term:term === "complet" ? numero : term, caps, includeInvoices:true, types:null, limit:10, offset:0 });
    expect(result.hits).toContainEqual(expect.objectContaining({ type:"of", id, code:numero, status:"TERMINE" }));
  });
  it("affiche les années les plus récentes avant les simples sous-chaînes", async () => {
    const result = await repoSearchTraceability({ term:"157", caps, includeInvoices:false, types:new Set(["of"]), limit:25, offset:0 });
    const recent = result.hits.findIndex(hit => hit.id === id);
    const previous = result.hits.findIndex(hit => hit.code === `OF-${Number(numero.slice(3,7)) - 1}-000157`);
    const substring = result.hits.findIndex(hit => hit.code === numero.slice(0,8) + "001570");
    expect(recent).toBeGreaterThanOrEqual(0);
    expect(previous).toBeGreaterThan(recent);
    expect(substring).toBeGreaterThan(previous);
  });

  it("préserve les résultats quand affaire ne comporte que la référence métier", async () => {
    const spy = vi.spyOn(pool, "query");
    let sql = "";
    try {
      const result = await repoSearchTraceability({ term:"157", caps, includeInvoices:true, types:null, limit:10, offset:0 });
      expect(result.partial).not.toBe(true);
      const searches = spy.mock.calls.map(args => String(args[0])).filter(q => q.includes("UNION ALL"));
      expect(searches).toHaveLength(1);
      sql = searches[0];
    } finally { spy.mockRestore(); }

    // Same projection as the original migration. No ALTER on the test database.
    const result = await pool.query(`
      WITH reference_only AS (
        SELECT id, reference, type_affaire, statut, date_ouverture, client_id FROM public.affaire
      )
      ${sql.replace(/public\.affaire af/g, "reference_only af")}
    `, ["%157%", "157"]);
    expect(result.rows).toContainEqual(expect.objectContaining({ type:"of", id, code:numero, status:"TERMINE" }));
  });
});
