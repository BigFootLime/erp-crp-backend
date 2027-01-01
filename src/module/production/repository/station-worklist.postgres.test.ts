import { readPlanningEligibleOfIds } from "../../planning/repository/planning-of-eligibility.repository";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { dossierSourceHash } from "../domain/of-dossier";
import { frozenStationPlansSql } from "./station-plan.sql";
import { repoResolveScan, repoWorklist } from "./station.repository";
import { assertCuttingTarget } from "./station-cutting.repository";

const dbName = "cerp_station_worklist_fixture";
const appUrl = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const ownerUrl = new URL(process.env.CERP_STATION_WORKLIST_OWNER_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  [appUrl, ownerUrl].every(url => url.hostname === "127.0.0.1" && url.pathname === "/" + dbName) &&
  /^\d{5}$/.test(appUrl.port) && appUrl.port === ownerUrl.port &&
  appUrl.username === "cerp_app" && ownerUrl.username === "cerp_station_fixture_owner";

describe.skipIf(!isolated)("Tablette — file atelier et découpe sur PostgreSQL jetable", () => {
  let owner: Pool;
  const machine = randomUUID();
  const otherMachine = randomUUID();
  const remoteMachine = randomUUID();
  const poste = randomUUID();
  const technicalVersion = randomUUID();
  const priorVersion = randomUUID();
  const activeRevision = randomUUID();
  const priorRevision = randomUUID();

  beforeAll(async () => {
    owner = new Pool({ connectionString: ownerUrl.toString() });
    const identity = "SELECT current_database() AS db, current_user AS actor, current_setting('cluster_name') AS cluster";
    expect((await owner.query(identity)).rows).toEqual([{db:dbName,actor:"cerp_station_fixture_owner",cluster:dbName}]);
    expect((await pool.query(identity)).rows).toEqual([{db:dbName,actor:"cerp_app",cluster:dbName}]);
    await owner.query(`
      CREATE TABLE machines(id uuid PRIMARY KEY, code text, name text, is_available boolean, workshop_zone text,status text DEFAULT 'ACTIVE');
      CREATE TABLE pieces_techniques(id uuid PRIMARY KEY, code_piece text, designation text);
      CREATE TABLE affaire(id bigint PRIMARY KEY, reference text);
      CREATE TABLE ordres_fabrication(
        id bigint PRIMARY KEY, numero text, statut text, priority text DEFAULT 'NORMAL',
        date_fin_prevue date DEFAULT '2026-12-15', quantite_lancee numeric, quantite_bonne numeric DEFAULT 0,
        quantite_rebut numeric DEFAULT 0, piece_technique_id uuid, affaire_id bigint, parent_of_id bigint,
        technical_snapshot jsonb DEFAULT '{}', technical_snapshot_sha256 text, piece_technique_version_id uuid,
        technical_readiness text, preparation_rules_version int DEFAULT 2
      );
      CREATE TABLE plan_of_actions(of_id bigint, target_id uuid, message text, decision text);
      CREATE TABLE production_consolidation_allocations(source_of_id bigint, state text);
      CREATE TABLE of_revisions(id uuid PRIMARY KEY, statut text);
      CREATE TABLE pieces_techniques_operations(id uuid PRIMARY KEY, type_operation text);
      CREATE TABLE of_operations(
        source_piece_operation_id uuid,
        id uuid PRIMARY KEY, of_id bigint NOT NULL REFERENCES ordres_fabrication(id), phase integer,
        designation text, status text DEFAULT 'TODO', revision_id uuid, machine_id uuid,
        started_at timestamptz, temps_total_planned numeric, temps_total_real numeric, tp numeric, tf_unit numeric, qte numeric, coef numeric
      );
      CREATE TABLE of_dossier_validations(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), of_id bigint, source_hash text, decided_at timestamptz, invalidated_at timestamptz, invalidation_reason text,
        evidence jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE TABLE planning_events(of_operation_id uuid, archived_at timestamptz, status text, start_ts timestamptz,
        end_ts timestamptz, machine_id uuid, poste_id uuid);
      CREATE TABLE of_material_needs(of_id bigint, operation_id uuid, need_kind text, superseded_at timestamptz, technical_version_id uuid, debit_rule jsonb);
      CREATE TABLE production_pointages(id uuid PRIMARY KEY, operation_id uuid, operator_user_id integer,
        status text, start_ts timestamptz, previous_segment_id uuid);
      CREATE TABLE production_pointage_events(pointage_id uuid, event_type text);
      CREATE TABLE planning_operation_dependencies(predecessor_id text, successor_id text);
      CREATE TABLE production_quantity_declarations(operation_id uuid);
      CREATE TABLE production_transfer_batches(operation_id uuid, successor_operation_id uuid,
        released_quantity numeric, material_debit_id uuid);
      CREATE TABLE of_receipts(of_id bigint);
      CREATE TABLE production_operation_quantities(operation_id uuid PRIMARY KEY, good numeric, scrap numeric, rework numeric, pending numeric);
      CREATE TABLE quality_control_plan(status text, trigger_type text, piece_version_id uuid, piece_technique_id uuid);
      CREATE TABLE quality_control(of_id bigint, trigger_type text, verdict text, verdict_computed text);
      CREATE TABLE ged_documents(id uuid PRIMARY KEY, title text, archived_at timestamptz, class_key text);
      CREATE TABLE ged_blobs(id uuid PRIMARY KEY, mime_type text, size_bytes bigint, sha256 text);
      CREATE TABLE ged_upload_sessions(id uuid PRIMARY KEY, scan_status text, quarantine_status text, document_id uuid, sha256 text, mime_type text, size_bytes bigint);
      CREATE TABLE ged_document_versions(id uuid PRIMARY KEY, document_id uuid, original_name text, blob_id uuid,
        upload_session_id uuid, status text, version_number int);
      CREATE TABLE ged_document_links(document_id uuid, entity_type text, entity_id text, link_role text);
      GRANT USAGE ON SCHEMA public TO cerp_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO cerp_app;
    `);
    await owner.query(`INSERT INTO machines(id,code,name,is_available,workshop_zone) VALUES
      ($1,'POSTE-A','Tour A',true,'USINAGE'),($2,'POSTE-B','Fraiseuse B',true,'USINAGE'),
      ($3,'POSTE-C','Tour C',true,'AUTRE')`, [machine, otherMachine, remoteMachine]);
    await owner.query("INSERT INTO of_revisions VALUES ($1,'ACTIVE'),($2,'OBSOLETE')", [activeRevision, priorRevision]);
  });

  afterAll(async () => { await pool.end(); await owner?.end(); });

  async function seed(id: number, opts: {
    status?: string; validation?: "current" | "absent" | "stale" | "invalidated"; revision?: string;
    slot?: "active" | "none" | "archived" | "cancelled" | "poste"; material?: "active" | "none" | "superseded" | "prior-version";
    machineId?: string | null; secondOperation?: boolean;
  } = {}) {
    const operationId = randomUUID();
    const machineId = opts.machineId === undefined ? machine : opts.machineId;
    const status = opts.status ?? "BROUILLON";
    await owner.query(`INSERT INTO ordres_fabrication(id,numero,statut,quantite_lancee,technical_snapshot_sha256,
      piece_technique_version_id,technical_readiness) VALUES($1,$2,$3,10,'technical',$4,'VALIDATED')`,
    [id,`OF-STATION-${id}`,status,technicalVersion]);
    const operations = [{id:operationId,phase:10,label:"Découpe",setup:0.25,unit:0.01,base:1,coefficient:1}];
    if (opts.secondOperation) operations.push({id:randomUUID(),phase:20,label:"Usinage",setup:0.1,unit:0.04,base:2,coefficient:1.1});
    for (const operation of operations) {
      await owner.query(`INSERT INTO of_operations(id,of_id,phase,designation,revision_id,machine_id,tp,tf_unit,qte,coef)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [operation.id,id,operation.phase,operation.label,opts.revision??activeRevision,machineId,
        operation.setup,operation.unit,operation.base,operation.coefficient]);
    }
    const slot = opts.slot ?? "active";
    if (slot !== "none") {
      await owner.query(`INSERT INTO planning_events VALUES($1,$2,$3,'2026-12-12 08:00:00+00','2026-12-12 09:00:00+00',$4,$5)`,
      [operationId,slot==="archived"?new Date():null,slot==="cancelled"?"CANCELLED":"PLANNED",
        slot==="poste"?null:machineId,slot==="poste"?poste:null]);
    }
    const material = opts.material ?? "active";
    if (material !== "none") {
      await owner.query("INSERT INTO of_material_needs VALUES($1,$2,'MATIERE',$3,$4)",
        [id,operationId,material==="superseded"?new Date():null,material==="prior-version"?priorVersion:technicalVersion]);
    }
    const validation = opts.validation ?? "current";
    const sourceHash = dossierSourceHash({technicalHash:"technical",revision:technicalVersion,
      quantity:validation==="stale"?9:10,operations});
    if (validation === "invalidated") {
      await owner.query("INSERT INTO of_dossier_validations(of_id,source_hash,decided_at) VALUES($1,$2,now()-interval '1 day')",
        [id,sourceHash]);
    }
    if (validation !== "absent") {
      await owner.query("INSERT INTO of_dossier_validations(of_id,source_hash,decided_at,invalidated_at) VALUES($1,$2,now(),$3)",
        [id,sourceHash,validation==="invalidated"?new Date():null]);
    }
  }

  it("écarte la découpe R00 obsolète et la phase déjà terminée de R01, sans bloquer la suite", async () => {
    await seed(911, { status: "EN_COURS", secondOperation: true });
    await owner.query("UPDATE of_operations SET status='DONE' WHERE of_id=911 AND phase=10");
    await owner.query(`INSERT INTO of_operations(id,of_id,phase,designation,revision_id,machine_id)
      VALUES($1,911,10,'Découpe R00',$2,$3)`, [randomUUID(), priorRevision, machine]);
    try {
      const filters = { machineId:null, workshopZone:null, q:"911", machineOnly:false, materialOnly:false, includeBlocked:true };
      const rows = await repoWorklist(filters);
      expect(rows.map(row => row.phase)).toEqual([20]);
      expect(rows[0].has_pending_predecessor).toBe(false);
      expect(await repoResolveScan("911/10", false)).toMatchObject({operation_id:null});
    } finally {
      await owner.query("UPDATE ordres_fabrication SET statut='ANNULE' WHERE id=911");
    }
  });

  it("retrouve par liste et scan une découpe terminée sans déclaration",async()=>{
    await seed(910,{status:"EN_COURS",secondOperation:true});
    await owner.query(`UPDATE ordres_fabrication SET technical_snapshot='{"operations":[{"phase":10,"type_operation":"DECOUPE"}]}' WHERE id=910`);
    const id=(await owner.query("UPDATE of_operations SET status='DONE' WHERE of_id=910 AND phase=10 RETURNING id")).rows[0].id;
    const filters={machineId:null,workshopZone:"USINAGE",q:"910",machineOnly:false,materialOnly:true,includeBlocked:true};
    expect((await repoWorklist(filters)).map(r=>r.operation_id)).toEqual([id]);
    expect(await repoResolveScan("910/10",true)).toMatchObject({operation_id:id});
    await owner.query("INSERT INTO production_quantity_declarations VALUES($1)",[id]);
    expect(await repoWorklist(filters)).toEqual([]);
    expect(await repoResolveScan("910/10",true)).toMatchObject({operation_id:null});
    await owner.query("UPDATE ordres_fabrication SET statut='ANNULE' WHERE id=910");
  });

  it("n’affiche que les phases engagées et conserve les OF lancés, le poste, la zone et le filtre matière", async () => {
    await seed(1,{secondOperation:true});
    await seed(2,{validation:"absent"});
    await seed(3,{slot:"archived"});
    await seed(4,{slot:"cancelled"});
    await seed(5,{validation:"stale"});
    await seed(6,{validation:"invalidated"});
    await seed(7,{revision:priorRevision});
    await seed(8,{material:"superseded"});
    await seed(9,{material:"prior-version"});
    await seed(10,{slot:"none",validation:"absent",status:"EN_COURS",material:"none"});
    await seed(11,{machineId:otherMachine});
    await seed(12,{machineId:remoteMachine});
    await seed(13,{machineId:null,slot:"poste",status:"PLANIFIE"});
    await seed(14,{status:"ANNULE"});
    await seed(15,{slot:"none",validation:"absent",status:"PLANIFIE",material:"none"});
    const filters = { machineId:machine,workshopZone:"USINAGE",q:null,machineOnly:true,includeBlocked:false,limit:30 };
    const workshop = await repoWorklist(filters);
    expect(workshop.map(row => row.of_id).sort((a,b)=>a-b)).toEqual([1,8,9]);
    const global = await repoWorklist({...filters, machineOnly:false});
    expect(global.map(row => row.of_id).sort((a,b)=>a-b)).toEqual([1,8,9,10,11,13,15]);
    expect(workshop.filter(row => row.of_id===1)).toMatchObject([{phase:10, of_statut:"BROUILLON", prepared_prelaunch:true}]);
    expect(global.find(row => row.of_id===10)).toMatchObject({of_statut:"EN_COURS",prepared_prelaunch:false});
    expect(global.find(row => row.of_id===15)).toMatchObject({of_statut:"PLANIFIE",prepared_prelaunch:false});
    await owner.query("UPDATE planning_events SET machine_id=$1 WHERE of_operation_id IN (SELECT id FROM of_operations WHERE of_id=11)", [machine]);
    expect(await repoWorklist({...filters,q:"11"})).toMatchObject([{of_id:11,machine_id:machine}]);
    expect(await repoWorklist({...filters,q:"11",machineId:otherMachine})).toEqual([]);
    const workshopOp = workshop.find(row => row.of_id === 1)!;
    await owner.query("INSERT INTO production_operation_quantities VALUES($1,3,1,1,1)",[workshopOp.operation_id]);
    await owner.query("UPDATE machines SET status='OUT_OF_SERVICE' WHERE id=$1",[machine]);
    const cutting = await repoWorklist({...filters,machineId:null,machineOnly:false,materialOnly:true});
    expect(cutting.find(row => row.of_id === 1)).toMatchObject({operation_remaining:4,machine_is_available:false});
    expect(cutting.map(row => row.of_id).sort((a,b)=>a-b)).toEqual([1,11,13]);
    expect((await repoWorklist({...filters,q:"OF-STATION-5",limit:1}))).toEqual([]);
    expect((await owner.query("SELECT statut FROM ordres_fabrication WHERE id=1")).rows).toEqual([{statut:"BROUILLON"}]);
  });

  it("signale la découpe planifiée sans besoin sans autoriser son scan ni son exécution", async () => {
    for (const [id, options] of [
      [41, {machineId:null,slot:"poste"}], [42, {slot:"archived"}], [43, {revision:priorRevision}],
      [44, {validation:"stale"}], [45, {validation:"absent"}], [46, {machineId:remoteMachine}],
      [47, {slot:"none"}], [48, {}], [49, {validation:"invalidated"}], [50, {slot:"cancelled"}],
    ] as const) {
      await seed(id, {status:"PLANIFIE",material:"none",...options});
      await owner.query("UPDATE ordres_fabrication SET technical_snapshot=$2::jsonb WHERE id=$1",
        [id,JSON.stringify({operations:[{phase:10,type_operation:id===48?"TOURNAGE":"DECOUPE"}]})]);
    }
    const filters = { machineId:null,workshopZone:"USINAGE",q:"OF-STATION-",machineOnly:false,materialOnly:true,includeBlocked:true };
    const rows = (await repoWorklist(filters)).filter(row => row.of_id >= 41);
    expect(rows).toMatchObject([{of_id:41,phase:10,material_preparation_required:true}]);
    expect(await repoWorklist({...filters,q:"41",limit:1})).toMatchObject([{of_id:41,material_preparation_required:true}]);
    expect(await repoWorklist({...filters,q:"41",includeBlocked:false})).toEqual([]);
    expect((await repoWorklist({...filters,q:"41",materialOnly:false}))[0]).not.toHaveProperty("material_preparation_required");
    expect(await repoResolveScan("41/10",true)).toMatchObject({of_id:41,operation_id:null});
    await expect(assertCuttingTarget(pool,41,rows[0].operation_id)).rejects.toMatchObject({code:"STATION_CUTTING_OPERATION_UNKNOWN"});
    await owner.query("INSERT INTO of_material_needs VALUES(41,$1,'MATIERE',NULL,$2)",[rows[0].operation_id,technicalVersion]);
    expect((await repoWorklist({...filters,q:"41"}))[0].material_preparation_required).toBeFalsy();
    expect(await repoResolveScan("41/10",true)).toMatchObject({operation_id:rows[0].operation_id});
  });

  it("retrouve un OF par son id interne et ne confond jamais sa phase avec un autre OF", async () => {
    await seed(16, { machineId: otherMachine, secondOperation: true });
    await seed(30, { machineId: otherMachine });
    await owner.query("UPDATE ordres_fabrication SET numero='OF-ATELIER-A' WHERE id=16");
    const filters = {machineId:null,workshopZone:"USINAGE",q:"16",machineOnly:false,materialOnly:true,includeBlocked:true,limit:1};
    const rows = await repoWorklist(filters);
    expect(rows).toMatchObject([{of_id:16, of_numero:"OF-ATELIER-A",phase:10}]);
    expect(await repoResolveScan("16")).toMatchObject({
      of_id: 16, operation_id: null, phase: null,
      choices: [{ phase: 10, designation: "Découpe" }, { phase: 20, designation: "Usinage" }],
    });
    expect(await repoResolveScan("16", false, otherMachine)).toMatchObject({ phase: 10 });
    expect(await repoResolveScan("16", false, machine)).toMatchObject({ operation_id: null });
    expect(await repoResolveScan("16/10",true)).toMatchObject({of_id:16,phase:10,operation_id:rows[0].operation_id});
    expect(await repoResolveScan("16/30",true)).toMatchObject({of_id:16,phase:null,operation_id:null});
    expect(await repoResolveScan("OF-ATELIER-A/20",true)).toMatchObject({of_id:16,operation_id:null});
    expect(await repoResolveScan("OF-ATELIER-A/20",false)).toMatchObject({of_id:16,phase:20});
  });
  it("retire les OF couverts du planning et du poste jusqu’à dissolution, y compris par scan", async () => {
    const ids = [801, 802, 803];
    for (const id of ids) await seed(id);
    const filters = { machineId:null, workshopZone:"USINAGE", q:"OF-STATION-80", machineOnly:false, includeBlocked:true };
    const source = (await repoWorklist(filters)).find(row => row.of_id === 801)!;
    await owner.query("INSERT INTO production_consolidation_allocations VALUES (801,'ACTIVE'),(802,'ACTIVE')");
    expect(await readPlanningEligibleOfIds(pool, ids)).toEqual(["803"]);
    for (const materialOnly of [false, true]) {
      expect((await repoWorklist({...filters, materialOnly})).map(row => row.of_id)).toEqual([803]);
      expect(await repoResolveScan("OF-STATION-801/10", materialOnly)).toBeNull();
      expect(await repoResolveScan("802", materialOnly)).toBeNull();
    }
    await expect(assertCuttingTarget(pool, 801, source.operation_id)).rejects.toMatchObject({code:"STATION_CUTTING_OPERATION_UNKNOWN"});
    await owner.query("UPDATE production_consolidation_allocations SET state='CANCELLED' WHERE source_of_id IN (801,802)");
    expect((await readPlanningEligibleOfIds(pool, ids)).sort()).toEqual(["801","802","803"]);
    expect((await repoWorklist(filters)).map(row => row.of_id).sort()).toEqual(ids);
    expect(await repoResolveScan("801/10", true)).toMatchObject({operation_id:source.operation_id});
    expect(await assertCuttingTarget(pool, 801, source.operation_id)).toBe(machine);
  });

  it("réserve les bruts prédécoupés au poste d’usinage dans la file et au scan", async () => {
    const id = 924;
    await seed(id, { status: "EN_COURS" });
    await owner.query("UPDATE ordres_fabrication SET technical_snapshot=$2::jsonb WHERE id=$1",
      [id, JSON.stringify({operations:[{phase:10, type_operation:"FRAISAGE"}]})]);
    await owner.query("UPDATE of_operations SET designation='Fraisage' WHERE of_id=$1", [id]);
    await owner.query("UPDATE of_material_needs SET debit_rule=$2::jsonb WHERE of_id=$1",
      [id, JSON.stringify({form:"UNIT", unitsPerBlank:1, kerfPerBlank:0})]);
    const filter = {machineId:null, workshopZone:"USINAGE", q:"OF-STATION-924", machineOnly:false, includeBlocked:true};
    expect(await repoWorklist({...filter, materialOnly:true})).toEqual([]);
    expect(await repoResolveScan("924/10", true)).toMatchObject({of_id:id, operation_id:null});
    const rows = await repoWorklist({...filter, materialOnly:false});
    expect(rows).toMatchObject([{of_id:id, phase:10, designation:"Fraisage"}]);
    expect(await repoResolveScan("924/10", false)).toMatchObject({of_id:id, operation_id:rows[0].operation_id});
  });

  it("épingle le plan de l’OF visé et conserve la PT sur l’OF voisin du même indice", async()=>{
    const [first,second]=[9751,9752];
    await seed(first);await seed(second);
    async function addFile(entity:string,parent:string,role:string) {
      const [id,version,blob,scan]=[randomUUID(),randomUUID(),randomUUID(),randomUUID()];
      const sha256=entity==="OF"?"a".repeat(64):"b".repeat(64);
      await owner.query("INSERT INTO ged_documents VALUES($1,'Essai',NULL,'PLAN_CLIENT')",[id]);
      await owner.query("INSERT INTO ged_blobs VALUES($1,'application/pdf',10,$2)",[blob,sha256]);
      await owner.query("INSERT INTO ged_upload_sessions VALUES($1,'clean','released',$2,$3,'application/pdf',10)",[scan,id,sha256]);
      await owner.query("INSERT INTO ged_document_versions VALUES($1,$2,'test.pdf',$3,$4,'APPLICABLE',1)",[version,id,blob,scan]);
      await owner.query("INSERT INTO ged_document_links VALUES($1,$2,$3,$4)",[id,entity,parent,role]);
      return {id,version_id:version,role:"PLAN_CLIENT",link_role:role,sha256,version_number:1,mime_type:"application/pdf"};
    }
    const pt=await addFile("PIECE_TECHNIQUE_VERSION",technicalVersion,"PLAN_CLIENT");
    const plan=await addFile("OF",String(first),"DOSSIER_OF");
    await owner.query("UPDATE ordres_fabrication SET technical_snapshot=$1::jsonb WHERE id IN ($2,$3)",
      [JSON.stringify({documents:[pt]}),first,second]);
    const read=async(id:number)=>(await pool.query(`
      SELECT p.id FROM (SELECT o.id AS of_id,o.* FROM ordres_fabrication o WHERE id=$1) b
      CROSS JOIN LATERAL (${frozenStationPlansSql("b")}) p ORDER BY p.position`,[id])).rows;
    expect(await read(first)).toEqual([{id:pt.version_id}]);
    await owner.query("UPDATE of_dossier_validations SET evidence=$1::jsonb WHERE of_id=$2",
      [JSON.stringify({ofDocumentRevision:technicalVersion,ofDocuments:[plan]}),first]);
    expect(await read(first)).toEqual([{id:plan.version_id}]);
    expect(await read(second)).toEqual([{id:pt.version_id}]);
    await owner.query("UPDATE ged_document_versions SET status='OBSOLETE' WHERE id=$1",[plan.version_id]);
    await owner.query("UPDATE of_dossier_validations SET invalidated_at=now() WHERE of_id=$1",[first]);
    expect(await read(first)).toEqual([{id:plan.version_id}]);
    await owner.query("UPDATE ged_document_links SET entity_id=$1 WHERE document_id=$2",[String(second),plan.id]);
    expect(await read(first)).toEqual([]);

    // Même fichier figé, anciens rôles toujours admis par le dossier technique.
    for (const role of ["PLAN","TECHNICAL_DRAWING"]) {
      await owner.query("UPDATE ged_document_links SET link_role=$1 WHERE document_id=$2",[role,pt.id]);
      await owner.query("UPDATE ordres_fabrication SET technical_snapshot=$1::jsonb WHERE id=$2",
        [JSON.stringify({documents:[{...pt,role,link_role:role}]}),second]);
      expect(await read(second)).toEqual([{id:pt.version_id}]);
    }
    await owner.query("UPDATE ged_documents SET class_key='FICHE_REGLAGE' WHERE id=$1",[pt.id]);
    expect(await read(second)).toEqual([]);
    await owner.query("UPDATE ged_documents SET class_key='PLAN_CLIENT' WHERE id=$1",[pt.id]);
    await owner.query("UPDATE ged_upload_sessions SET scan_status='pending' WHERE document_id=$1",[pt.id]);
    expect(await read(second)).toEqual([]);
    await owner.query("UPDATE ged_upload_sessions SET scan_status='clean' WHERE document_id=$1",[pt.id]);
    await owner.query("UPDATE ged_document_links SET entity_id=$1 WHERE document_id=$2",[randomUUID(),pt.id]);
    expect(await read(second)).toEqual([]);
  });
});
