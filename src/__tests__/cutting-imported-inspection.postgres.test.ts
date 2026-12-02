import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IMPORTED_INSPECTION_EVIDENCE_SQL } from "../module/production/repository/imported-inspection.sql";

const filename = "20261201_execution_imported_inspection.sql";
const patch = (name: string) => readFileSync(resolve("db/patches", name), "utf8");
const migration = patch(filename);
const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();

it("keeps the database and tablet imported inspection predicates in sync", () => {
  expect(normalize(migration)).toContain(normalize(IMPORTED_INSPECTION_EVIDENCE_SQL));
});

const fixture = "cerp_cutting_guard_fixture";
const url = new URL(process.env.CERP_CUTTING_GUARD_FIXTURE_URL ?? "postgres://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && url.hostname === "127.0.0.1"
  && url.pathname === "/" + fixture && url.username === "fixture_owner" && /^\d{5}$/.test(url.port)
  && !url.search && !url.hash;

describe.skipIf(!isolated)("cutting start with a frozen inspection document", () => {
  const db = new Client({ connectionString: url.href });
  const start = () => db.query("INSERT INTO production_pointages(of_id,operation_id) SELECT 1,id FROM of_operations");
  const denied = (code = "OF_PREPARATION_REQUIRED") => expect(start()).rejects.toMatchObject({
    code: "23514", message: expect.stringContaining(code),
  });

  beforeAll(async () => {
    await db.connect();
    expect((await db.query("SELECT current_database() AS db,current_setting('cluster_name') AS cluster")).rows)
      .toEqual([{ db: fixture, cluster: fixture }]);
    await db.query("BEGIN");
    await db.query(`
      CREATE TABLE ordres_fabrication(id bigint PRIMARY KEY, preparation_rules_version int, technical_readiness text,
        technical_snapshot_sha256 text, technical_snapshot jsonb, technical_preparation jsonb, quantite_lancee numeric,
        piece_technique_version_id uuid DEFAULT gen_random_uuid(), piece_technique_id uuid DEFAULT gen_random_uuid());
      CREATE TABLE of_operations(id uuid DEFAULT gen_random_uuid(), of_id bigint, phase int, revision_id uuid);
      CREATE TABLE of_revisions(id uuid, statut text);
      CREATE TABLE of_self_inspection_sheets(id uuid DEFAULT gen_random_uuid(), of_id bigint, state text, snapshot jsonb);
      CREATE TABLE of_dossier_validations(of_id bigint, invalidated_at timestamptz);
      CREATE TABLE production_pointages(of_id bigint, operation_id uuid);
      CREATE TABLE piece_version_programming_tasks(id uuid,piece_technique_version_id uuid,of_id bigint,status text,program_reference text);
      CREATE TABLE ged_upload_sessions(id uuid DEFAULT gen_random_uuid(),scan_status text,quarantine_status text);
      CREATE TABLE ged_blobs(id uuid DEFAULT gen_random_uuid(),sha256 text);
      CREATE TABLE ged_documents(id uuid DEFAULT gen_random_uuid(),archived_at timestamptz);
      CREATE TABLE ged_document_versions(id uuid DEFAULT gen_random_uuid(),document_id uuid,blob_id uuid,upload_session_id uuid,status text);
      CREATE TABLE ged_document_links(document_id uuid,entity_type text,entity_id text,link_role text);
      INSERT INTO ged_upload_sessions(scan_status,quarantine_status) VALUES('clean','released');
      INSERT INTO ged_blobs(sha256) VALUES(repeat('a',64));
      INSERT INTO ged_documents DEFAULT VALUES;
      INSERT INTO ged_document_versions(document_id,blob_id,upload_session_id,status)
        SELECT d.id,b.id,u.id,'APPLICABLE' FROM ged_documents d,ged_blobs b,ged_upload_sessions u;
      INSERT INTO ordres_fabrication(id,preparation_rules_version,technical_readiness,technical_snapshot_sha256,
        technical_snapshot,technical_preparation,quantite_lancee)
        SELECT 1,2,'VALIDATED',repeat('b',64),jsonb_build_object(
          'operations','[{"phase":10,"type_operation":"DECOUPE"}]'::jsonb,
          'preparation_evidence',jsonb_build_object('documents',jsonb_build_array(jsonb_build_object(
            'role','FICHE_AUTOCONTROLE','id',v.document_id,'version_id',v.id,'sha256',b.sha256)))), '{}',50
        FROM ged_document_versions v JOIN ged_blobs b ON b.id=v.blob_id;
      INSERT INTO ged_document_links SELECT d.id,'PIECE_TECHNIQUE_VERSION',o.piece_technique_version_id::text,'FICHE_AUTOCONTROLE'
        FROM ged_documents d,ordres_fabrication o;
      INSERT INTO of_operations(of_id,phase) VALUES(1,10);
      INSERT INTO of_dossier_validations VALUES(1,NULL);
      GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO cerp_app;
    `);
    const old = patch("20261006_of_completion_before_planning.sql").match(/CREATE OR REPLACE FUNCTION[\s\S]+?END \$\$;/);
    if (!old) throw new Error("Missing historical guard");
    await db.query(old[0]);
    await db.query("CREATE TRIGGER guard_preparation_execution_712 BEFORE INSERT OR UPDATE ON production_pointages FOR EACH ROW EXECUTE FUNCTION fn_guard_preparation_execution_712()");
    await db.query("SAVEPOINT old_guard");
    await db.query("SET LOCAL ROLE cerp_app");
    await denied();
    await db.query("ROLLBACK TO old_guard");
    await db.query(migration);
    await db.query("SET LOCAL ROLE cerp_app");
  });
  beforeEach(async () => { await db.query("SAVEPOINT example"); });
  afterEach(async () => { await db.query("ROLLBACK TO example"); });
  afterAll(async () => { try { await db.query("ROLLBACK"); } finally { await db.end(); } });

  it("accepts the exact applicable imported sheet on the frozen revision", async () => {
    expect((await start()).rowCount).toBe(1);
  });
  it("accepts the frozen part-level sheet linked by the approved technical dossier", async () => {
    await db.query("UPDATE ged_document_links SET entity_type='PIECE_TECHNIQUE',entity_id=(SELECT piece_technique_id::text FROM ordres_fabrication),link_role='DOSSIER_TECHNIQUE'");
    expect((await start()).rowCount).toBe(1);
  });
  it.each([
    ["quarantined", "UPDATE ged_upload_sessions SET quarantine_status='held'"],
    ["unscanned", "UPDATE ged_upload_sessions SET scan_status='pending'"],
    ["withdrawn", "UPDATE ged_document_versions SET status='OBSOLETE'"],
    ["archived", "UPDATE ged_documents SET archived_at=now()"],
    ["different revision", "UPDATE ged_document_links SET entity_id=gen_random_uuid()::text"],
    ["different bytes", "UPDATE ged_blobs SET sha256=repeat('c',64)"],
    ["not frozen", "UPDATE ordres_fabrication SET technical_snapshot=technical_snapshot-'preparation_evidence'"],
    ["older rules", "UPDATE ordres_fabrication SET preparation_rules_version=1"],
  ])("rejects imported evidence that is %s", async (_reason, change) => {
    await db.query(change);
    await denied();
  });
  it("requires a validated dossier after accepting the sheet", async () => {
    await db.query("UPDATE of_dossier_validations SET invalidated_at=now()");
    await denied("OF_DOSSIER_REQUIRED");
  });
  it("still requires a program for machining", async () => {
    await db.query("UPDATE ordres_fabrication SET technical_snapshot=jsonb_set(technical_snapshot,'{operations,0,type_operation}',to_jsonb('USINAGE'::text))");
    await denied("OF_PROGRAMMING_REQUIRED");
  });
  it("retains the generated sheet path and its quantity check", async () => {
    await db.query(`WITH sheet AS (INSERT INTO of_self_inspection_sheets(of_id,state,snapshot)
      VALUES(1,'READY','{"of":{"quantite_lancee":50}}') RETURNING id)
      UPDATE ordres_fabrication SET technical_preparation=jsonb_build_object('self_inspection_sheet_id',sheet.id),
        technical_snapshot=technical_snapshot-'preparation_evidence' FROM sheet`);
    expect((await start()).rowCount).toBe(1);
    await db.query("UPDATE ordres_fabrication SET quantite_lancee=51");
    await denied();
  });
});
