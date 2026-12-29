import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import pool from "../../../config/database";
import { errorHandler } from "../../../middlewares/errorHandler";
import routes from "../routes/production.routes";
import { dossierSourceHash } from "../domain/of-dossier";
import {
  assertMachiningGroupAdditionalQuantityEditable, assertNoActiveMachiningGroups,
} from "./machining-group-guards.repository";

vi.mock("../../auth/middlewares/auth.middleware", async importOriginal => {
  const actual = await importOriginal<typeof import("../../auth/middlewares/auth.middleware")>();
  return {
    ...actual,
    authenticateToken: ((req, res, next) => {
      const role = req.header("x-fixture-role");
      if (!role) {
        res.status(401).json({ code: "UNAUTHORIZED" });
        return;
      }
      req.user = { id: 7, username: "fixture", email: "fixture@example.test", role } as typeof req.user;
      next();
    }) satisfies express.RequestHandler,
  };
});

const fixtureDatabase = "cerp_machining_group_fixture";
const appUrl = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const adminUrl = new URL(process.env.CERP_MACHINING_GROUP_FIXTURE_OWNER_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  [appUrl, adminUrl].every(url => url.hostname === "127.0.0.1" && url.pathname === "/" + fixtureDatabase) &&
  /^\d{5}$/.test(appUrl.port) && adminUrl.port === appUrl.port &&
  appUrl.username === "cerp_app" && adminUrl.username === "cerp_machining_owner";

describe.skipIf(!isolated)("regroupement d’usinage HTTP sur PostgreSQL isolé", () => {
  const app = express();
  app.use(express.json());
  app.use("/production", routes);
  app.use(errorHandler);
  const post = (path: string, body: object = {}, role = "Production") =>
    request(app).post("/production/" + path).set("x-fixture-role", role).send(body);
  const get = (path: string, role = "Atelier") =>
    request(app).get("/production/" + path).set("x-fixture-role", role);
  let owner: Pool;
  const patch = "db/patches/20261130_production_machining_groups.sql";

  beforeAll(async () => {
    owner = new Pool({ connectionString: adminUrl.toString() });
    const identitySql = "SELECT current_database() AS db,current_user AS actor";
    expect((await owner.query(identitySql)).rows).toEqual([{ db: fixtureDatabase, actor: "cerp_machining_owner" }]);
    expect((await pool.query(identitySql)).rows).toEqual([{ db: fixtureDatabase, actor: "cerp_app" }]);
    await owner.query(`
      CREATE TABLE users (id integer PRIMARY KEY);
      INSERT INTO users VALUES (7);
      CREATE TABLE planning_central_settings (singleton boolean PRIMARY KEY, revision bigint NOT NULL);
      INSERT INTO planning_central_settings VALUES(true,1);
      CREATE TABLE piece_technique_versions (id uuid PRIMARY KEY, indice text, indice_externe_original text, plan_reference text);
      CREATE TABLE ordres_fabrication (
        id bigint PRIMARY KEY, numero text, statut text, piece_technique_id uuid, article_id uuid, client_id text,
        piece_technique_version_id uuid, updated_at timestamptz DEFAULT now(), technical_snapshot_sha256 text,
        technical_readiness text, preparation_rules_version int, technical_snapshot jsonb,
        quantite_lancee numeric, quantite_bonne numeric DEFAULT 0, quantite_rebut numeric DEFAULT 0, date_lancement_reelle date
      );
      CREATE TABLE of_dossier_validations (id uuid DEFAULT gen_random_uuid(), of_id bigint, source_hash text, decided_at timestamptz DEFAULT now(), invalidated_at timestamptz);
      CREATE TABLE of_revisions (id uuid PRIMARY KEY, statut text, snapshot jsonb);
      CREATE TABLE pieces_techniques_operations (id uuid PRIMARY KEY, type_operation text, consignes text, designation_2 text);
      CREATE TABLE workshop_operation_settings (of_operation_id uuid PRIMARY KEY,settings jsonb NOT NULL);
      CREATE TABLE of_operations (
        id uuid PRIMARY KEY, of_id bigint REFERENCES ordres_fabrication(id), phase int, designation text,
        revision_id uuid, source_piece_operation_id uuid, status text DEFAULT 'TODO', started_at timestamptz, ended_at timestamptz,
        numero_programme text, programme_ponctuel text, notes text,
        tp numeric DEFAULT 0, tf_unit numeric DEFAULT 0, qte numeric DEFAULT 1, coef numeric DEFAULT 1
      );
      CREATE TABLE production_consolidations (producer_of_id bigint, state text);
      CREATE TABLE production_consolidation_allocations (source_of_id bigint, state text);
      CREATE TABLE subcontract_work_packages (id uuid PRIMARY KEY, of_operation_id uuid, status text);
      CREATE TABLE subcontract_work_package_ledger (package_id uuid,event_type text);
      CREATE TABLE subcontract_operation_completions (operation_id uuid);
      CREATE TABLE production_pointages (of_id bigint, operation_id uuid);
      CREATE TABLE of_time_logs (of_operation_id uuid);
      CREATE TABLE production_quantity_declarations (of_id bigint, operation_id uuid);
      CREATE TABLE production_material_debits (of_id bigint);
      CREATE TABLE production_transfer_batches (subcontract_origin_id uuid);
      CREATE TABLE commande_fournisseur_ligne (id uuid PRIMARY KEY, of_id bigint, type text);
      CREATE TABLE reception_fournisseur_lignes (commande_fournisseur_ligne_id uuid, qty_received numeric);
      CREATE TABLE erp_audit_logs (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, created_at timestamptz DEFAULT now(), user_id integer,
        event_type text, action text, page_key text, entity_type text, entity_id text, path text, client_session_id text,
        ip text, user_agent text, device_type text, os text, browser text, details jsonb
      );
      CREATE TABLE realtime_stream_enqueue_state (stream_id text PRIMARY KEY, next_ordinal bigint, updated_at timestamptz);
      CREATE TABLE erp_outbox_events (
        event_key text PRIMARY KEY, aggregate_type text, aggregate_id text, event_type text, payload jsonb,
        correlation_id uuid, status text, available_at timestamptz, realtime_stream_id text, realtime_stream_ordinal bigint
      );
      CREATE TABLE app_feature_flags (key text, enabled boolean);
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO cerp_app;
      GRANT UPDATE(revision) ON planning_central_settings TO cerp_app;
      GRANT UPDATE(updated_at) ON ordres_fabrication TO cerp_app;
      GRANT INSERT ON erp_audit_logs, erp_outbox_events, realtime_stream_enqueue_state TO cerp_app;
      GRANT UPDATE ON realtime_stream_enqueue_state TO cerp_app;
    `);
    expect((await get("workbench/config")).body.machining_grouping_enabled).toBe(false);
    await owner.query(readFileSync(patch, "utf8"));
    expect((await get("workbench/config")).body.machining_grouping_enabled).toBe(true);
  });

  afterAll(async () => { await pool.end(); await owner?.end(); });

  async function validateDossier(id: number) {
    const { rows: [of] } = await owner.query(`SELECT technical_snapshot_sha256, piece_technique_version_id,
      quantite_lancee::float8 AS quantity FROM ordres_fabrication WHERE id = $1`, [id]);
    const { rows: operations } = await owner.query(`SELECT id::text, phase, designation AS label, tp::float8 AS setup,
      tf_unit::float8 AS unit, qte::float8 AS base, coef::float8 AS coefficient FROM of_operations WHERE of_id = $1`, [id]);
    await owner.query("UPDATE of_dossier_validations SET invalidated_at=now() WHERE of_id=$1 AND invalidated_at IS NULL", [id]);
    const hash = dossierSourceHash({
      technicalHash: of.technical_snapshot_sha256, revision: of.piece_technique_version_id, quantity: of.quantity, operations,
    });
    await owner.query("INSERT INTO of_dossier_validations(of_id,source_hash) VALUES($1,$2)", [id, hash]);
  }

  async function seed(baseId: number, additionalId: number, start: "none" | "running" | "done" = "none") {
    const structure = {
      operations: [{ phase: 20, type_operation: "TOURNAGE", machine_family_code: "T", numero_programme: "P20" }],
    };
    const additional = { operations: [...structure.operations, { phase: 50, type_operation: "SOUS_TRAITANCE" }] };
    const revision = randomUUID(), revised = randomUUID(), piece = randomUUID(), article = randomUUID();
    await owner.query("INSERT INTO piece_technique_versions VALUES($1,'A',NULL,'P01'),($2,'A-02','A','P01')", [revision, revised]);
    await owner.query(`INSERT INTO ordres_fabrication(
        id,numero,statut,piece_technique_id,article_id,client_id,piece_technique_version_id,technical_snapshot_sha256,
        technical_readiness,preparation_rules_version,technical_snapshot,quantite_lancee)
      VALUES ($1::bigint,'OF-'||$1::bigint::text,$3,$4,$5,'CL1',$6,'base','VALIDATED',2,$7::jsonb,140),
             ($2::bigint,'OF-'||$2::bigint::text,'PLANIFIE',$4,$5,'CL1',$8,'extra','VALIDATED',2,$9::jsonb,5)`,
    [baseId, additionalId, start === "none" ? "PLANIFIE" : "EN_COURS", piece, article, revision, structure, revised, additional]);
    const baseOp = randomUUID(), incomingOp = randomUUID(), passivation = randomUUID();
    await owner.query(`INSERT INTO of_operations(id,of_id,phase,designation,status)
      VALUES($1,$2,20,'Tournage',$3),($4,$5,20,'Tournage','TODO'),($6,$5,50,'Passivation','TODO')`,
    [baseOp, baseId, start === "none" ? "TODO" : start.toUpperCase(), incomingOp, additionalId, passivation]);
    await validateDossier(baseId);
    await validateDossier(additionalId);
    return { pair: { base_of_id: baseId, additional_of_id: additionalId }, baseOp, incomingOp, passivation };
  }

  it("compare les programmes dans leur ordre d’exécution, y compris les corrections propres à l’OF", async () => {
    const { pair,baseOp,incomingOp } = await seed(71,72);
    const correction = async (id:string,programs:string[]) => owner.query(
      `INSERT INTO workshop_operation_settings(of_operation_id,settings)
       VALUES($1,$2::jsonb) ON CONFLICT(of_operation_id) DO UPDATE SET settings=EXCLUDED.settings`,
      [id, JSON.stringify({programmes_complementaires:programs})]);
    const preview = () => post("machining-groups/preview",pair);
    await owner.query(`UPDATE ordres_fabrication SET technical_snapshot =
       jsonb_set(technical_snapshot,'{operations,0,programmes_complementaires}','["P20-FIN","P20-POL"]') WHERE id=71`);
    const changed = await preview();
    expect(changed.body.code,JSON.stringify(changed.body)).toBe("MACHINING_GROUP_NO_COMMON_OPERATION");
    await correction(incomingOp,["P20-POL","P20-FIN"]);
    expect((await preview()).body.code).toBe("MACHINING_GROUP_NO_COMMON_OPERATION");
    await correction(incomingOp,["P20-FIN","P20-POL"]);
    const eligible = await preview();
    expect(eligible.status,JSON.stringify(eligible.body)).toBe(200);
    await correction(baseOp,["P20-FIN"]);
    const command = { ...pair, expected_version:eligible.body.expected_version, idempotency_key:randomUUID() };
    expect((await post("machining-groups",command)).body.code).toBe("MACHINING_GROUP_NO_COMMON_OPERATION");
    await correction(incomingOp,["P20-FIN"]);
    const outdated = await post("machining-groups",command);
    expect(outdated.status, JSON.stringify(outdated.body)).toBe(409);
    expect(outdated.body.code).toBe("MACHINING_GROUP_PREVIEW_CHANGED");
    expect((await owner.query("SELECT * FROM production_machining_group_members WHERE of_id IN (71,72)")).rows).toEqual([]);
    await owner.query("UPDATE of_operations SET programme_ponctuel='P20-EXCEPTION' WHERE id=$1",[baseOp]);
    expect((await preview()).body.code).toBe("MACHINING_GROUP_NO_COMMON_OPERATION");
  });

  it("lie les deux OF, conserve leurs opérations, bloque la quantité et garde la trace de déliaison", async () => {
    const { pair, passivation } = await seed(11, 12, "done");
    const before = (await owner.query(`SELECT to_jsonb(op) AS operation
      FROM of_operations op WHERE of_id IN (11,12) ORDER BY of_id,phase`)).rows;
    expect((await post("machining-groups/preview", pair, "Atelier")).status).toBe(403);
    const preview = await post("machining-groups/preview", pair);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({
      additional_quantity: 5, base_machining_started: true, base_subcontract_dispatched: false,
      operations: [{ phase: 20, base_operation_finished: true }],
    });

    const body = { ...pair, expected_version: preview.body.expected_version, idempotency_key: randomUUID() };
    const created = await post("machining-groups", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.group.operations).toHaveLength(1);
    expect(created.body.group.operations.map((op: { additional_operation_id: string }) => op.additional_operation_id)).not.toContain(passivation);
    expect((await post("machining-groups", body)).body).toEqual(created.body);
    expect((await post("machining-groups", { ...body, additional_of_id: 99 })).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await get("ofs/11/machining-group")).body).toEqual(created.body);
    expect((await get("ofs/12/machining-group", "Achat")).status).toBe(403);
    await expect(assertNoActiveMachiningGroups(pool, [11])).rejects.toMatchObject({ code: "MACHINING_GROUP_ALREADY_LINKED" });
    await expect(assertMachiningGroupAdditionalQuantityEditable(pool, 12)).rejects.toMatchObject({ code: "MACHINING_GROUP_QUANTITY_LOCKED" });
    await expect(assertMachiningGroupAdditionalQuantityEditable(pool, 11)).resolves.toBeUndefined();

    const response = await post("machining-groups/" + created.body.group.id + "/unlink");
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.group).toMatchObject({ status: "UNLINKED", additional_quantity: 5 });
    expect((await post("machining-groups/" + created.body.group.id + "/unlink")).body).toEqual(response.body);
    expect((await get("ofs/12/machining-group")).body).toEqual({ group: null });
    await expect(assertMachiningGroupAdditionalQuantityEditable(pool, 12)).resolves.toBeUndefined();
    expect((await owner.query("SELECT to_jsonb(op) AS operation FROM of_operations op WHERE of_id IN (11,12) ORDER BY of_id,phase")).rows).toEqual(before);
    expect((await owner.query("SELECT action FROM erp_audit_logs ORDER BY id")).rows).toEqual([
      { action: "production.machining-group.link" }, { action: "production.machining-group.unlink" },
    ]);
  });

  it("recalcule le seuil sous le verrou même si l’expédition intervient entre l’aperçu et la confirmation", async () => {
    const { pair, baseOp } = await seed(21, 22, "running");
    const preview = await post("machining-groups/preview", pair);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const packageId = randomUUID();
    const tx = await owner.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SELECT revision FROM planning_central_settings WHERE singleton FOR UPDATE");
      await tx.query("INSERT INTO subcontract_work_packages VALUES($1,$2,'SENT')", [packageId, baseOp]);
      await tx.query("INSERT INTO subcontract_work_package_ledger VALUES ($1,'ISSUE')", [packageId]);
      const confirmation = post("machining-groups", {
        ...pair, expected_version: preview.body.expected_version, idempotency_key: randomUUID(),
      }).then(result => result);
      let blocked = false;
      for (let retry = 0; retry < 20 && !blocked; retry++) {
        const state = await owner.query(`SELECT 1 FROM pg_stat_activity WHERE usename='cerp_app'
          AND wait_event_type='Lock' AND query LIKE 'SELECT revision FROM public.planning_central_settings%'`);
        blocked = state.rows.length > 0;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      await tx.query("COMMIT");
      expect(blocked).toBe(true);
      const result = await confirmation;
      expect(result.status).toBe(409);
      expect(result.body.code).toBe("MACHINING_GROUP_BASE_TOO_LATE");
      expect((await get("ofs/21/machining-group")).body).toEqual({ group: null });
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });

  it("accepte un départ attesté avant le début d’usinage et recalcule une quantité modifiée", async () => {
    const { pair, baseOp } = await seed(31, 32);
    const packageId = randomUUID();
    await owner.query("INSERT INTO subcontract_work_packages VALUES($1,$2,'CLOSED')", [packageId, baseOp]);
    await owner.query("INSERT INTO subcontract_work_package_ledger VALUES($1,'ISSUE'),($1,'RETURN')", [packageId]);
    const first = await post("machining-groups/preview", pair);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ base_subcontract_dispatched: true, base_machining_started: false, additional_quantity: 5 });
    await owner.query("UPDATE ordres_fabrication SET quantite_lancee=6 WHERE id=32");
    const stale = await post("machining-groups", {
      ...pair, expected_version: first.body.expected_version, idempotency_key: randomUUID(),
    });
    expect(stale.body.code).toBe("MACHINING_GROUP_DOSSIER_NOT_VALIDATED");
    expect((await post("machining-groups/preview", pair)).status).toBe(409);
    await validateDossier(32);
    const changed = await post("machining-groups", {
      ...pair, expected_version: first.body.expected_version, idempotency_key: randomUUID(),
    });
    expect(changed.body.code).toBe("MACHINING_GROUP_PREVIEW_CHANGED");
    const next = await post("machining-groups/preview", pair);
    expect(next.body.additional_quantity).toBe(6);
  });
});
