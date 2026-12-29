import { randomInt, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { readWorkstationDefaults, saveWorkstationSetup } from "./workstation-defaults.repository";
import pool from "../../../config/database";
import { seedProductionWorkbenchFixture, seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import { copyPieceOperationsToOf, loadApplicableTechnicalSnapshot } from "../domain/of-generation";
import { readMaterialTx } from "./of-material.repository";
import { evaluateOfPreparation, repoReviewPreparationStock, repoSavePreparationDecisions } from "./production-preparation.repository";
import { repoAssignPreparationPoste, repoPrepareOperationProgramming } from "./preparation-actions.repository";
import { repoSubmitOfTechnicalPreparation, repoValidateOfTechnicalPreparation } from "./production.repository";
import { repoGenerateSelfInspection } from "./self-inspection.repository";
import { repoCreateGammeRevision } from "../../gammes/repository/gammes.repository";
import { repoCreateGammeOperation, repoListGammeOperations, repoReorderGammeOperations, repoPublishGamme, repoUpdateGammeOperation } from "../../gammes/repository/gamme-operations.repository";
import { readOperationQualifications } from "../../planning/repository/planning-operation-resources.repository";
import { assertOperationResourceCompatible } from "../../planning/repository/planning.repository";
import { readPlanningProcurementTx } from "../../planning/repository/planning-procurement.repository";
import { readCentralDependencies, readCentralSnapshot } from "../../planning/repository/planning-central.repository";
import { addAchatSVC, updateAchatSVC } from "../../pieces-techniques/services/pieces-techniques.service";
import { addAchatSchema } from "../../pieces-techniques/validators/pieces-techniques.validators";
import { confirmStockFinishArticleSVC, previewStockFinishArticleSVC } from "../../surface-finish/services/surface-finish.service";
import { stockArticleFinishConfirmBodySchema, stockArticleFinishPreviewBodySchema } from "../../surface-finish/validators/surface-finish.validators";
import { repoValidateArticle } from "../../stock/repository/stock-article-lifecycle.repository";
import { repoBindSymmetricOfSplit, repoGetSymmetricOfSplit, repoReleaseSymmetricOfSplit } from "./symmetric-of-split.repository";

const managed = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";

type Fixture = Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>;

async function confirmQuantity(f: Fixture, id: number) {
  const evaluation = await evaluateOfPreparation(pool,id);
  expect(evaluation.stock_candidates).toEqual([]);
  const confirmed=await repoReviewPreparationStock(id,{
    source_hash:evaluation.stock_hash,expected_updated_at:evaluation.of.updated_at,
    reason:"Aucun lot de recette disponible, quantité de cet OF confirmée.",
  },f.audit);
  expect(confirmed.items.find(item=>item.key==="stock_compatibility")?.status).toBe("READY");
  return confirmed;
}

async function addControl(f: Fixture, gammeId: string) {
  // A fresh stack has no default inspection bench. Qualify this routing only.
  const station = await pool.query<{ id: string }>(
    "INSERT INTO public.postes(code,label,is_active) VALUES($1,'Contrôle de recette',true) RETURNING id::text",
    ["CT-" + randomUUID().slice(0, 12)],
  );
  return repoCreateGammeOperation(gammeId, {
    designation:"Contrôle final", type_operation:"CONTROLE", poste_id: station.rows[0].id,
    temps_unitaire_minutes:2,
  },f.audit);
}

describe.skipIf(!managed)("PT documents in a managed disposable workbench", () => {
  afterAll(() => pool.end());

  it("lie deux OF de finition en préparation puis projette l’usinage commun une seule fois", async () => {
    const {applyCentralSimulation,createOfAutoSimulation}=await import("../../planning/services/planning-central.service");
    const {buildDocumentPayload}=await import("../services/of-versioning.service");
    const common = await seedProductionWorkbenchFixture();
    const left = await seedProductionWorkbenchFixture();
    const right = await seedProductionWorkbenchFixture();
    const [commonId, leftId, rightId] = [common.ids[0], left.ids[0], right.ids[0]];
    const machine = randomUUID(), calendar = randomUUID();
    await pool.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
      VALUES($1,$2,'Machine paire gauche-droite','MILLING','ACTIVE',true,'F',$3,$3)`,[machine,`QA-PAIRE-${machine.slice(0,8)}`,common.audit.user_id]);
    await pool.query(`INSERT INTO public.programmation_calendars(id,code,label,timezone,working_days,day_start,day_end)
      VALUES($1,$2,'Calendrier paire gauche-droite','Europe/Paris',ARRAY[1,2,3,4,5],'07:00','19:00')`,[calendar,`QA-PAIRE-${calendar.slice(0,8)}`]);
    await pool.query(`INSERT INTO public.planning_resource_calendars(resource_id,machine_id,calendar_id) VALUES($1,$2,$3)`,[`machine:${machine}`,machine,calendar]);
    await pool.query(`UPDATE public.pieces_techniques_operations SET machine_id=$1 WHERE gamme_id=ANY($2::uuid[])`,[machine,[common.gamme,left.gamme,right.gamme]]);
    const approveWithoutExternalWork = async (fixture: typeof common, id: number) => {
      const before = await evaluateOfPreparation(pool, id);
      return repoSavePreparationDecisions(id, {
        version_id: fixture.version, expected_version: before.profile_version, expected_updated_at: before.of.updated_at,
        decisions: {
          treatment: {mode:"NOT_REQUIRED",reason:"Aucune finition externe sur ce dossier fictif"},
          subcontract: {mode:"NOT_REQUIRED",reason:"Phases réalisées en interne"},
        },
      }, fixture.audit);
    };
    await approveWithoutExternalWork(common, commonId);
    const commonPrep = await confirmQuantity(common, commonId);
    await repoValidateOfTechnicalPreparation({id:commonId,body:{expected_updated_at:commonPrep.of.updated_at},audit:common.audit});
    const input = {leftOfId:leftId,rightOfId:rightId,idempotencyKey:randomUUID()};
    await expect(repoBindSymmetricOfSplit(commonId,input,common.audit)).rejects.toMatchObject({code:"SYMMETRIC_SPLIT_DUPLICATE_MATERIAL"});
    for (const fixture of [left,right]) {
      await pool.query(`DELETE FROM public.pieces_techniques_achats
        WHERE piece_technique_version_id=$1 AND type_achat='MATIERE'`,[fixture.version]);
      await approveWithoutExternalWork(fixture,fixture.ids[0]);
    }
    expect((await evaluateOfPreparation(pool,leftId)).items.find(item=>item.key==='material')?.status).toBe('MISSING');

    const {split} = await repoBindSymmetricOfSplit(commonId,input,common.audit);
    expect(split?.members.map(member=>[member.member_role,Boolean(member.operation_id)]))
      .toEqual([["COMMON",true],["LEFT",false],["RIGHT",false]]);
    expect((await repoBindSymmetricOfSplit(commonId,input,common.audit)).split?.id).toBe(split?.id);
    await expect(repoReleaseSymmetricOfSplit(commonId,randomUUID(),common.audit)).rejects.toMatchObject({code:"SYMMETRIC_SPLIT_ROUTE_CHANGED"});
    await expect(pool.query(`INSERT INTO public.of_symmetric_split_releases(split_id,quantity,inspection_version_id,created_by)
      SELECT $1,1,current_version_id,$2 FROM public.ged_documents WHERE id='92000000-0000-4000-8000-000000000005'`,
      [split!.id,common.audit.user_id])).rejects.toMatchObject({code:"23514"});
    for (const fixture of [left,right]) {
      const id = fixture.ids[0];
      const prepared = await confirmQuantity(fixture,id);
      expect(prepared.items.find(item=>item.key==='material')).toMatchObject({status:"NOT_REQUIRED",scope:"OF"});
      expect(prepared.ready).toBe(true);
      await repoValidateOfTechnicalPreparation({id,body:{expected_updated_at:prepared.of.updated_at},audit:fixture.audit});
      const frozen = await evaluateOfPreparation(pool,id);
      expect(frozen.sources.symmetric_finishing?.common_of_id).toBe(commonId);
      expect(frozen.items.find(item=>item.key==='material')?.status).toBe('NOT_REQUIRED');
      const {payload}=await buildDocumentPayload(id,{documentStatut:"BROUILLON",generatedAt:new Date().toISOString(),auteur:null});
      expect(payload.technicalEvidence).toMatchObject({materialNotRequired:true,commonMachiningOf:commonPrep.of.numero});
      expect(payload.decoupe.methodeCalcul).toContain(commonPrep.of.numero);
      const sibling = await evaluateOfPreparation(pool,fixture.ids[1]);
      expect(sibling.items.find(item=>item.key==='material')?.status).toBe('MISSING');
    }
    const placed = (await repoGetSymmetricOfSplit(commonId)).split!.members;
    const predecessor = `op:${placed.find(member=>member.member_role==='COMMON')!.operation_id}`;
    const links=(await readCentralDependencies(pool)).filter(link=>link.predecessorId===predecessor);
    expect(links).toHaveLength(2);
    expect(links).toEqual(expect.arrayContaining(placed.filter(member=>member.member_role!=='COMMON').map(member=>({
      predecessorId:predecessor,successorId:`op:${member.operation_id}`,transferQuantity:10,releasedQuantity:0,lagMinutes:0,
    }))));

    const previousActivation=(await pool.query(`SELECT activation FROM public.planning_central_settings WHERE singleton`)).rows[0].activation;
    onTestFinished(async()=>{ await pool.query(`UPDATE public.planning_central_settings SET activation=$1 WHERE singleton`,[previousActivation]); });
    await pool.query(`UPDATE public.planning_central_settings SET activation='COMMIT' WHERE singleton`);
    const planningDay=new Date(Date.now()+48*3600_000);
    planningDay.setUTCHours(8,0,0,0);
    while([0,6].includes(planningDay.getUTCDay())) planningDay.setUTCDate(planningDay.getUTCDate()+1);
    const start=planningDay.toISOString();
    const leftPreview=await createOfAutoSimulation(leftId,start,false,left.audit,randomUUID());
    expect(leftPreview.result.conflicts.filter(conflict=>conflict.blocking!==false)).toEqual([]);
    const leftTask=`op:${placed.find(member=>member.member_role==='LEFT')!.operation_id}`;
    const rightTask=`op:${placed.find(member=>member.member_role==='RIGHT')!.operation_id}`;
    expect(leftPreview.result.changes.map(change=>change.taskId).sort()).toEqual([predecessor,leftTask].sort());
    const leftResult=await applyCentralSimulation(leftPreview.id,leftPreview.revision,left.audit,randomUUID());
    const rightPreview=await createOfAutoSimulation(rightId,start,false,right.audit,randomUUID());
    expect(rightPreview.result.conflicts.filter(conflict=>conflict.blocking!==false)).toEqual([]);
    expect(rightPreview.result.changes.map(change=>change.taskId)).toEqual([rightTask]);
    const rightResult=await applyCentralSimulation(rightPreview.id,rightPreview.revision,right.audit,randomUUID());
    expect(leftResult.result.feasible).toBe(true);
    expect(rightResult.result.feasible).toBe(true);
    const commitments=(await pool.query<{of_id:number;segments:number;starts:string;ends:string}>(`
      SELECT of_id::int,count(*)::int AS segments,min(start_ts)::text AS starts,max(end_ts)::text AS ends
      FROM public.planning_events WHERE of_id=ANY($1::bigint[]) AND archived_at IS NULL AND status='PLANNED'
      GROUP BY of_id`,[[commonId,leftId,rightId]])).rows;
    const commonSlot=commitments.find(commitment=>commitment.of_id===commonId);
    expect(commonSlot?.segments).toBe(1);
    expect(commitments).toHaveLength(3);
    for (const finishing of commitments.filter(row=>row.of_id!==commonId)) {
      expect(Date.parse(finishing.starts)).toBeGreaterThanOrEqual(Date.parse(commonSlot!.ends));
    }
    const {readOperationReadinessTx}=await import("./operation-readiness.repository");
    for (const id of [leftId,rightId]) {
      const readiness=await readOperationReadinessTx(pool,id);
      expect(readiness.operations[0]?.blockers).toContainEqual(expect.objectContaining({code:"SYMMETRIC_SPLIT_WAITING"}));
    }
  });

  it.each([
    { code: "MAIN_OEUVRE", label: "Main-d’œuvre" },
    { code: "FRAISAGE-CONVENTIONNEL-RECETTE", label: "Fraisage conventionnel de recette" },
  ])("affecte le poste autonome $label à une phase manuelle de cet OF", async ({ code, label }) => {
    const f = await seedProductionWorkbenchFixture();
    const [id, otherId] = f.ids;
    const source = (await pool.query(`UPDATE public.pieces_techniques_operations SET type_operation='AUTRE',
      machine_family_code=NULL,machine_id=NULL,poste_id=NULL WHERE gamme_id=$1 RETURNING id::text`,[f.gamme])).rows[0].id;
    const poste = (await pool.query(`INSERT INTO public.postes(code,label,is_active)
      VALUES($1,$2,true) ON CONFLICT(code) DO UPDATE SET is_active=true
      RETURNING id::text`, [code, label])).rows[0].id;
    await pool.query(`INSERT INTO public.erp_settings(key,value_json) VALUES('production.workstation_defaults',
      '{"postes":{"AUTRE":null},"programmer_user_ids":[]}'::jsonb) ON CONFLICT(key) DO UPDATE SET value_json=
      jsonb_set(public.erp_settings.value_json,'{postes,AUTRE}','null'::jsonb,true)`);
    const draft = await evaluateOfPreparation(pool,id);
    expect(draft.resource_preparation).toContainEqual(expect.objectContaining({operation_id:source,issue:expect.any(String),
      manual_postes:expect.arrayContaining([{id:poste,label}])}));
    expect((await pool.query("SELECT count(*)::int AS count FROM public.of_operations WHERE of_id=$1",[id])).rows[0].count).toBe(0);
    const input={operation_id:source,version_id:f.version,expected_updated_at:draft.of.updated_at,poste_id:poste};
    await expect(repoAssignPreparationPoste(id,{...input,poste_id:randomUUID()},f.audit)).rejects.toMatchObject({code:"POSTE_INCOMPATIBLE"});
    const result=await repoAssignPreparationPoste(id,input,f.audit);
    expect(result.resource_preparation).toContainEqual(expect.objectContaining({operation_id:source,resource:label,issue:null}));
    await expect(repoAssignPreparationPoste(id,input,f.audit)).rejects.toMatchObject({code:"CONCURRENT_MODIFICATION"});
    const other=await evaluateOfPreparation(pool,otherId);
    expect(other.resource_preparation).toContainEqual(expect.objectContaining({operation_id:source,issue:expect.any(String)}));
    const tx=await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(`UPDATE public.ordres_fabrication SET technical_preparation=technical_preparation #- ARRAY['manual_postes',$2,'type_operation'] WHERE id=$1`, [id, source]);
      expect((await evaluateOfPreparation(tx,id)).resource_preparation).toContainEqual(expect.objectContaining({operation_id:source,resource:label,issue:null}));
      expect(await copyPieceOperationsToOf(tx,{of_id:id,piece_technique_id:f.piece,gamme_id:f.gamme})).toBeGreaterThan(0);
      expect((await tx.query("SELECT poste_id::text FROM public.of_operations WHERE of_id=$1 AND source_piece_operation_id=$2",[id,source])).rows[0].poste_id).toBe(poste);
      expect((await tx.query("SELECT poste_id::text FROM public.pieces_techniques_operations WHERE id=$1",[source])).rows[0].poste_id).toBeNull();
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  });

  it.each(["ASSEMBLAGE", "MONTAGE"] as const)("affecte le même établi à une phase %s sans changer les postes habituels", async (type) => {
    const f = await seedProductionWorkbenchFixture();
    const [id, otherId] = f.ids;
    const source = (await pool.query(`UPDATE public.pieces_techniques_operations SET type_operation=$2,
      machine_family_code=NULL,machine_id=NULL,poste_id=NULL WHERE gamme_id=$1 RETURNING id::text`, [f.gamme, type])).rows[0].id;
    const poste = (await pool.query(`INSERT INTO public.postes(code,label,is_active)
      VALUES('ASSEMBLAGE','Établi de recette',true) ON CONFLICT(code) DO UPDATE SET is_active=true
      RETURNING id::text,label`)).rows[0];
    const unrelated = (await pool.query(`INSERT INTO public.postes(code,label,is_active)
      VALUES($1,'Poste témoin sans qualification',true) RETURNING id::text`, [`OTHER-${f.code}`])).rows[0].id;
    await pool.query(`INSERT INTO public.erp_settings(key,value_json) VALUES('production.workstation_defaults',
      '{"postes":{"ASSEMBLAGE":null,"MONTAGE":null,"LAVAGE":null},"programmer_user_ids":[]}'::jsonb) ON CONFLICT(key) DO UPDATE SET value_json=
      jsonb_set(public.erp_settings.value_json,'{postes}',(public.erp_settings.value_json->'postes')||(excluded.value_json->'postes'))`);

    const draft = await evaluateOfPreparation(pool, id);
    expect(draft.resource_preparation).toContainEqual(expect.objectContaining({operation_id: source, issue: expect.any(String),
      manual_postes: expect.arrayContaining([poste])}));
    const input = {operation_id: source, version_id: f.version, expected_updated_at: draft.of.updated_at, poste_id: poste.id};
    await expect(repoAssignPreparationPoste(id, {...input, poste_id: unrelated}, f.audit)).rejects.toMatchObject({code: "POSTE_INCOMPATIBLE"});
    const result = await repoAssignPreparationPoste(id, input, f.audit);
    expect(result.resource_preparation).toContainEqual(expect.objectContaining({operation_id: source, resource: poste.label, issue: null}));
    expect((await evaluateOfPreparation(pool, otherId)).resource_preparation).toContainEqual(expect.objectContaining({operation_id: source, issue: expect.any(String)}));
    expect((await readWorkstationDefaults()).defaults.postes[type]).toBeNull();

    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SAVEPOINT before_copy");
      await copyPieceOperationsToOf(tx, {of_id: id, piece_technique_id: f.piece, gamme_id: f.gamme});
      expect((await tx.query("SELECT poste_id::text FROM public.of_operations WHERE of_id=$1 AND source_piece_operation_id=$2", [id, source])).rows[0].poste_id).toBe(poste.id);
      await tx.query("ROLLBACK TO SAVEPOINT before_copy");
      await tx.query("UPDATE public.pieces_techniques_operations SET type_operation='LAVAGE' WHERE id=$1", [source]);
      const changed = await evaluateOfPreparation(tx, id);
      expect(changed.resource_preparation).toContainEqual(expect.objectContaining({operation_id: source, issue: expect.stringContaining("Lavage")}));
      await copyPieceOperationsToOf(tx, {of_id: id, piece_technique_id: f.piece, gamme_id: f.gamme});
      expect((await tx.query("SELECT poste_id::text FROM public.of_operations WHERE of_id=$1 AND source_piece_operation_id=$2", [id, source])).rows[0].poste_id).toBeNull();
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  });

  it("retire les besoins de matière et la découpe du seul OF acheté avec matière fournisseur", async () => {
    const f = await seedProductionWorkbenchFixture();
    const id = f.ids[0];
    const cut = (await pool.query(`UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',
      machine_family_code=NULL,machine_id=NULL,designation='Débit initial' WHERE gamme_id=$1 RETURNING id::text`,[f.gamme])).rows[0].id;
    const external = (await pool.query(`INSERT INTO public.pieces_techniques_operations(piece_technique_id,gamme_id,phase,ordre,designation,type_operation,cf_id,coef,tp,tf_unit,qte,taux_horaire,temps_fabrication,temps_total,cout_mo)
      VALUES($1,$2,20,20,'Usinage externe avec matière','SOUS_TRAITANCE',$3,1,0,1,1,0,1,1,0) RETURNING id::text`,[f.piece,f.gamme,f.cf])).rows[0].id;
    const article=randomUUID();
    await pool.query(`INSERT INTO public.articles(id,code,designation,article_type,unite,lot_tracking,is_active,article_category,stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
      VALUES($1,$2,'Achat de la pièce avec matière','PURCHASED','u',true,true,'achat',true,'PIECE_COMMERCE',$1,1,1,'VALIDE',false,1)`,[article,`ST-PIECE-COMMERCE-${f.code}-A`]);
    await pool.query(`INSERT INTO public.article_subcontract_definition(article_id,piece_technique_id,piece_technique_version_id,family_label,description,material_provider,plan_reference)
      VALUES($1,$2,$3,'Pièce commerce','Achat de la pièce avec matière','SUPPLIER','PLAN-ST-FIXTURE')`,[article,f.piece,f.version]);
    await pool.query(`INSERT INTO public.pieces_techniques_achats(piece_technique_id,piece_technique_version_id,phase,nom,designation,type_achat,article_id,quantite,unite_prix)
      VALUES($1,$2,20,'Usinage fournisseur','Usinage fournisseur','SOUS_TRAITANCE',$3,1,'u')`,[f.piece,f.version,article]);
    const prep=await evaluateOfPreparation(pool,id);
    expect(prep.sources.operations.map(op=>op.id)).toEqual([external]);
    expect(prep.sources.purchases.map(p=>p.type_achat)).toEqual(["SOUS_TRAITANCE"]);
    expect(prep.sources.supplier_manufacturing_exclusions?.operations).toEqual([cut]);
    const material=await readMaterialTx(pool,id,"launch-quantity");
    expect(material.needs).toHaveLength(0);
    const technical=await loadApplicableTechnicalSnapshot(pool,f.piece,{pinned_version_id:f.version,pinned_gamme_id:f.gamme,preparation_evidence:prep.sources});
    const tx=await pool.connect();
    try {
      await tx.query("BEGIN");
      expect(await copyPieceOperationsToOf(tx,{of_id:id,piece_technique_id:f.piece,gamme_id:f.gamme,
        excluded_operations:technical.excluded_operations})).toBe(1);
      expect((await tx.query("SELECT source_piece_operation_id::text AS source FROM public.of_operations WHERE of_id=$1",[id])).rows).toEqual([{source:external}]);
      expect((await tx.query("SELECT count(*)::int AS count FROM public.pieces_techniques_operations WHERE gamme_id=$1",[f.gamme])).rows[0].count).toBe(2);
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  });

  it("valide et génère la reprise interne après une ébauche fournie sans créer de besoin de brut", async () => {
    const f = await seedProductionWorkbenchFixture();
    const [id] = f.ids;
    await pool.query("DELETE FROM public.pieces_techniques_achats WHERE piece_technique_version_id=$1", [f.version]);
    await pool.query("UPDATE public.pieces_techniques_operations SET numero_programme='QA-REPRISE' WHERE gamme_id=$1", [f.gamme]);
    const article = randomUUID();
    await pool.query(`INSERT INTO public.articles(id,code,designation,article_type,unite,lot_tracking,is_active,article_category,
      stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
      VALUES($1,$2,'Ébauche synthétique','PURCHASED','u',true,true,'achat',true,'PIECE_COMMERCE',$1,1,1,'VALIDE',false,1)`,
      [article, `ST-PIECE-COMMERCE-${f.code}-A`]);
    await pool.query("INSERT INTO public.article_category_link(article_id,category_code) VALUES($1,'sous_traitance')", [article]);
    await pool.query(`INSERT INTO public.article_subcontract_definition(article_id,piece_technique_id,piece_technique_version_id,
      family_label,description,material_provider,plan_reference)
      VALUES($1,$2,$3,'Pièce commerce','Ébauche synthétique','SUPPLIER','PLAN-ST-FIXTURE')`, [article, f.piece, f.version]);

    const { gamme } = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID());
    const external = await repoCreateGammeOperation(gamme.id, {
      designation: "Ébauche avec matière fournisseur", type_operation: "SOUS_TRAITANCE",
      temps_unitaire_minutes: 0,
    }, f.audit);
    const draftOps = await repoListGammeOperations(gamme.id);
    await repoReorderGammeOperations(gamme.id, [external.id, ...draftOps.filter(op => op.id !== external.id).map(op => op.id)], f.audit, {
      expected_operations: draftOps.map(op => ({ id: op.id, updated_at: op.updated_at! })),
    });
    const original = await evaluateOfPreparation(pool, id);
    const decisions = await repoSavePreparationDecisions(id, {
      version_id: f.version, expected_version: original.profile_version, expected_updated_at: original.of.updated_at,
      decisions: { treatment: { mode: "NOT_REQUIRED", reason: "Aucun traitement selon le plan synthétique" } },
    }, f.audit);
    expect(decisions.items.find(item => item.key === "material")?.status).toBe("MISSING");
    const purchase = await addAchatSVC(f.piece, addAchatSchema.parse({ body: {
      type_achat: "SOUS_TRAITANCE", article_id: article, piece_technique_version_id: f.version,
      designation: "Ébauche synthétique", quantite: 1, unite_prix: "u", gamme_operation_id: external.id,
      fournisseur_id: "50000000-0000-4000-8000-000000000001",
      preparation_of: { id, expected_updated_at: decisions.of.updated_at },
    } }).body, f.audit);
    expect(purchase).toMatchObject({ gamme_operation_id: external.id, phase: 10 });
    expect((await evaluateOfPreparation(pool,id)).items).toContainEqual(
      expect.objectContaining({key:"routing",status:"BLOCKED",detail:expect.stringContaining("Contrôle")}));
    await addControl(f,gamme.id);
    const ready = await confirmQuantity(f,id);
    expect(ready.items.find(item => item.key === "material")).toMatchObject({ status: "NOT_REQUIRED", required: false });
    expect(ready.items.filter(item => item.required && item.status !== "READY")).toEqual([]);
    expect(ready.ready).toBe(true);

    await repoValidateOfTechnicalPreparation({ id, body: { expected_updated_at: ready.of.updated_at }, audit: f.audit });
    const frozen = await evaluateOfPreparation(pool, id);
    expect(frozen.of.technical_snapshot_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.items.find(item => item.key === "material")?.status).toBe("NOT_REQUIRED");
    expect((await readMaterialTx(pool, id)).needs).toHaveLength(0);
    const operations = (await pool.query("SELECT id::text, phase FROM public.of_operations WHERE of_id=$1 ORDER BY phase", [id])).rows;
    expect(operations.map(operation => operation.phase)).toEqual([10, 20, 30]);
    expect((await readPlanningProcurementTx(pool, id)).entries).toContainEqual(expect.objectContaining({
      kind: "PRESTATION", articleId: article, operationId: operations[0].id,
    }));
  });

  it("réutilise la programmation inchangée et demande une nouvelle confirmation de quantité sur chaque OF", async () => {
    const f = await seedProductionWorkbenchFixture();
    const [originalId, repeatId, reviewId, newIndexId] = f.ids;
    await pool.query("UPDATE public.pieces_techniques_operations SET numero_programme='QA-CNC' WHERE gamme_id=$1", [f.gamme]);
    let original = await evaluateOfPreparation(pool, originalId);
    original = await repoSavePreparationDecisions(originalId, {
      expected_updated_at: original.of.updated_at, version_id: f.version, expected_version: original.profile_version,
      decisions: {
        treatment: { mode: "NOT_REQUIRED", reason: "Aucun procédé pour cette pièce" },
        subcontract: { mode: "NOT_REQUIRED", reason: "Fabrication interne" },
      },
    }, f.audit);
    const [operation] = original.programming_operations;
    original = await repoPrepareOperationProgramming(originalId, {
      expected_updated_at: original.of.updated_at, operation_id: operation.operation_id, operation_hash: operation.operation_hash,
      mode: "NOT_REQUIRED", reason: "Un programme existant est disponible", estimated_hours: 0,
    }, f.audit);
    original = await repoReviewPreparationStock(originalId, {
      expected_updated_at: original.of.updated_at, source_hash: original.stock_hash, reason: "Aucun lot disponible",
    }, f.audit);
    await repoValidateOfTechnicalPreparation({ id: originalId, body: { expected_updated_at: original.of.updated_at }, audit: f.audit });
    const frozenOriginal = await evaluateOfPreparation(pool, originalId);

    let repeat = await evaluateOfPreparation(pool, repeatId);
    expect(repeat.of.quantite_lancee).not.toBe(original.of.quantite_lancee);
    expect(repeat.stock_candidates).toEqual([]);
    expect(repeat.stock_review).toBeNull();
    expect(repeat.items).toContainEqual(expect.objectContaining({key:"stock_compatibility",status:"MISSING"}));
    await expect(repoValidateOfTechnicalPreparation({id:repeatId, body:{expected_updated_at:repeat.of.updated_at}, audit:f.audit})).rejects.toMatchObject({
      status:422,code:"OF_TECHNICAL_PREPARATION_INCOMPLETE",details:{missing_sections: ["stock_compatibility"]},
    });
    repeat=await confirmQuantity(f,repeatId);
    expect(repeat.stock_review).toMatchObject({decision:"NO_REUSE",source_hash:repeat.stock_hash});
    expect(repeat.items).toContainEqual(expect.objectContaining({ key: "stock_compatibility", status: "READY" }));
    expect(repeat.programming_operations[0]).toMatchObject({ status: "NOT_REQUIRED", inherited_from_of_id: originalId });
    expect(repeat.of.technical_preparation?.operation_programming).toBeUndefined();
    await repoValidateOfTechnicalPreparation({ id: repeatId, body: { expected_updated_at: repeat.of.updated_at }, audit: f.audit });
    const frozenRepeat = await evaluateOfPreparation(pool, repeatId);
    expect(frozenRepeat.of.technical_snapshot_sha256).toBeTruthy();
    expect(frozenRepeat.stock_review?.decision).toBe("NO_REUSE");
    expect(frozenRepeat.stock_review?.inherited_from_of_id ?? null).toBeNull();
    expect((await pool.query("SELECT decision,source_hash FROM public.of_stock_reviews WHERE of_id=$1", [repeatId])).rows[0])
      .toEqual({ decision: "NO_REUSE", source_hash: repeat.stock_hash });
    expect(frozenRepeat.of.technical_preparation?.operation_programming?.[operation.operation_id])
      .toMatchObject({ mode: "NOT_REQUIRED", inherited_from_of_id: originalId });

    const draft = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID());
    const [copied] = await repoListGammeOperations(draft.gamme.id);
    await pool.query("UPDATE public.ordres_fabrication SET technical_preparation=technical_preparation||jsonb_build_object('selected_gamme_id',$2::text) WHERE id=$1", [reviewId, draft.gamme.id]);
    const copiedUnchanged = await evaluateOfPreparation(pool, reviewId);
    expect(copiedUnchanged.programming_operations[0]).toMatchObject({
      operation_id: copied.id, status: "NOT_REQUIRED", inherited_from_of_id: originalId,
    });
    await repoUpdateGammeOperation(draft.gamme.id, copied.id, { numero_programme: "QA-CHANGED", expected_updated_at: copied.updated_at }, f.audit);
    await seedWorkbenchStock(f, 4);
    const changed = await evaluateOfPreparation(pool, reviewId);
    expect(changed.programming_operations[0]).toMatchObject({ status: "TODO" });
    expect(changed.stock_review).toBeNull();
    expect(changed.items).toContainEqual(expect.objectContaining({ key: "stock_compatibility", status: "MISSING" }));

    const versionId = randomUUID(), versionCode = `${f.code}-B`;
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,
      date_revision,version_interne,code_metier,code_metier_normalise) VALUES($1,$2,'B',$3,'BROUILLON',false,now(),2,$3,$3)`, [versionId, f.piece, versionCode]);
    await pool.query("UPDATE public.ordres_fabrication SET technical_preparation=technical_preparation||jsonb_build_object('selected_version_id',$2::text) WHERE id=$1", [newIndexId, versionId]);
    expect((await evaluateOfPreparation(pool, newIndexId)).inherited_preparation).toEqual({ programming: {}, stock_review: null });
    expect((await evaluateOfPreparation(pool, originalId)).of.technical_snapshot_sha256).toBe(frozenOriginal.of.technical_snapshot_sha256);
  });

  it("validates a manual assembly with subcomponents without inventing material, external processes or CNC", async () => {
    const child = await seedProductionWorkbenchFixture();
    const f = await seedProductionWorkbenchFixture({ child });
    const [id] = f.ids;
    const poste = (await pool.query(`INSERT INTO public.postes(code,label,is_active)
      VALUES($1,'Montage de recette',true) RETURNING id`, [f.code])).rows[0].id;
    await pool.query(`UPDATE public.pieces_techniques_operations SET type_operation='ASSEMBLAGE',designation='Assemblage',
      machine_family_code=NULL,machine_id=NULL,poste_id=NULL WHERE gamme_id=$1`, [f.gamme]);
    const previous = await readWorkstationDefaults(pool);
    onTestFinished(async () => {
      if (previous.expected_updated_at === null) {
        await pool.query("DELETE FROM public.erp_settings WHERE key='production.workstation_defaults'");
      } else {
        await pool.query("UPDATE public.erp_settings SET value_json=$1 WHERE key='production.workstation_defaults'", [previous.defaults]);
      }
    });
    const configure = async (assembly: string | null) => {
      const current = await readWorkstationDefaults(pool);
      await saveWorkstationSetup({ ...current.defaults, postes:{ ...current.defaults.postes, ASSEMBLAGE:assembly },
        expected_updated_at:current.expected_updated_at }, f.audit.user_id);
    };
    await configure(null);
    const missing = await evaluateOfPreparation(pool,id);
    expect(missing.ready).toBe(false);
    expect(missing.resource_preparation).toMatchObject([{phase:10,issue:"Aucun poste de travail configuré pour Assemblage."}]);
    await configure(poste);
    const draft = await confirmQuantity(f,id);
    expect(draft.resource_preparation).toMatchObject([{phase:10,source:"DEFAULT",resource:"Montage de recette",issue:null}]);
    expect(draft.version?.manufacturing_mode).toBe("ASSEMBLY");
    expect(draft.sources.components).toHaveLength(1);
    expect(draft.programming_operations).toEqual([]);
    expect(draft.items.filter(item => item.required && item.status !== "READY")).toEqual([]);
    for (const key of ["material","treatment","subcontract","programming"]) {
      expect(draft.items.find(item=>item.key===key)).toMatchObject({status:"NOT_REQUIRED",required:false});
    }
    expect(draft.decisions).toEqual({});
    expect(draft.ready).toBe(true);
    await repoSubmitOfTechnicalPreparation({ id, body:{expected_updated_at:draft.of.updated_at}, audit:f.audit });
    const submitted = await evaluateOfPreparation(pool,id);
    await repoValidateOfTechnicalPreparation({ id, body:{expected_updated_at:submitted.of.updated_at}, audit:f.audit });
    const frozen = await evaluateOfPreparation(pool,id);
    expect(frozen.of.technical_snapshot_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.sources.components).toEqual(draft.sources.components);
    expect((await pool.query("SELECT poste_id FROM public.of_operations WHERE of_id=$1 AND phase=10",[id])).rows).toEqual([{poste_id:poste}]);
    expect(frozen.items.find(item=>item.key==="material")?.status).toBe("NOT_REQUIRED");
    expect(frozen.decisions).toEqual({});
  });

  it("uses a new treatment phase linked from purchases in the current OF and its planning only after validation", async () => {
    const f = await seedProductionWorkbenchFixture();
    const [id, other, locked, otherVersionOrder] = f.ids;
    await pool.query("UPDATE public.pieces_techniques_operations SET numero_programme='QA-CNC' WHERE gamme_id=$1", [f.gamme]);
    const finish = randomUUID(), revision = randomUUID();
    const finishTitle = `Anodisation de recette ${finish.slice(0, 8)}`;
    const family = (await pool.query("SELECT code FROM public.surface_finish_families WHERE label='Anodisation'")).rows[0].code;
    await pool.query(`INSERT INTO public.surface_finishes(id,code,family_code,procede,designation_courte,statut)
      VALUES($1,$2,$3,'Anodisation',$4,'ACTIVE')`, [finish, `FIN-${randomInt(100_000, 999_999)}`, family, finishTitle]);
    await pool.query(`INSERT INTO public.surface_finish_revisions(id,finish_id,revision,statut,norme,unite_achat)
      VALUES($1,$2,1,'ACTIVE','ISO 7599','PCE')`, [revision, finish]);
    await pool.query("UPDATE public.surface_finishes SET current_revision_id=$2 WHERE id=$1", [finish, revision]);
    const actor = { user_id: f.audit.user_id, role: f.audit.user_role ?? null };
    const spec = stockArticleFinishPreviewBodySchema.parse({
      piece_technique_id: f.piece, piece_technique_version_id: f.version, finish_revision_id: revision,
    });
    const preview = await previewStockFinishArticleSVC(spec, actor);
    const issued = await confirmStockFinishArticleSVC(stockArticleFinishConfirmBodySchema.parse({
      ...spec, traceability: { no_certificate: true }, decision: "CREATE", preview_hash: preview.preview_hash, spec_fingerprint: preview.spec_fingerprint,
    }), f.audit, actor, randomUUID());
    const articleId = issued.article.id;
    const article = (await pool.query("SELECT row_version::int FROM public.articles WHERE id=$1", [articleId])).rows[0];
    await repoValidateArticle(articleId, { expected_row_version: article.row_version }, f.audit);
    const initial = await evaluateOfPreparation(pool, id);
    const before = await repoSavePreparationDecisions(id, {
      expected_updated_at: initial.of.updated_at, version_id: f.version, expected_version: initial.profile_version,
      decisions: {
        material: { mode: "REQUIRED" }, treatment: { mode: "REQUIRED" },
        subcontract: { mode: "NOT_REQUIRED", reason: "Usinage interne" },
        programming: { mode: "NONE", reason: "Programme déjà disponible" },
      },
    }, f.audit);
    expect(before.items.find(i => i.key === "treatment")).toMatchObject({status:"MISSING",required:true});
    const draft = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID());
    const op = await repoCreateGammeOperation(draft.gamme.id, {
      numero_operation: 20, designation: "Procédé à rattacher", type_operation: "SOUS_TRAITANCE", temps_unitaire_minutes: 0,
    }, f.audit);
    const body = addAchatSchema.parse({ body: {
      type_achat: "TRAITEMENT", article_id: articleId, designation: issued.article.designation,
      nom: issued.article.designation, quantite: 1, unite_prix: "PCE",
      piece_technique_version_id: f.version, gamme_operation_id: op.id,
      preparation_of: { id, expected_updated_at: before.of.updated_at },
    } }).body;
    const foreign = await seedProductionWorkbenchFixture();
    const foreignOrder = await evaluateOfPreparation(pool, foreign.ids[0]);
    await expect(addAchatSVC(f.piece, {
      ...body, preparation_of: { id: foreign.ids[0], expected_updated_at: foreignOrder.of.updated_at },
    }, f.audit)).rejects.toMatchObject({ code: "PURCHASE_OF_MISMATCH" });
    const otherVersionId = randomUUID();
    const otherVersionCode = `${f.code}-B`;
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,
      date_revision,version_interne,code_metier,code_metier_normalise)
      VALUES($1,$2,'B',$3,'BROUILLON',false,now(),2,$3,$3)`, [otherVersionId, f.piece, otherVersionCode]);
    await pool.query(`UPDATE public.ordres_fabrication
      SET technical_preparation=technical_preparation||jsonb_build_object('selected_version_id',$2::text) WHERE id=$1`,
    [otherVersionOrder, otherVersionId]);
    const otherVersion = await evaluateOfPreparation(pool, otherVersionOrder);
    await expect(addAchatSVC(f.piece, {
      ...body, preparation_of: { id: otherVersionOrder, expected_updated_at: otherVersion.of.updated_at },
    }, f.audit)).rejects.toMatchObject({ code: "PURCHASE_OF_VERSION_CHANGED" });
    await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='VALIDATED' WHERE id=$1", [locked]);
    const lockedOrder = await evaluateOfPreparation(pool, locked);
    await expect(addAchatSVC(f.piece, {
      ...body, preparation_of: { id: locked, expected_updated_at: lockedOrder.of.updated_at },
    }, f.audit)).rejects.toMatchObject({ code: "OF_PREPARATION_LOCKED" });
    const purchase = await addAchatSVC(f.piece, body, f.audit);
    expect(purchase?.gamme_operation_id).toBe(op.id);
    const withoutSupplier = await evaluateOfPreparation(pool, id);
    expect(withoutSupplier.items.find(i => i.key === "treatment")).toMatchObject({status:"READY",required:true});
    expect(withoutSupplier.sources.purchases.find(p=>p.id===purchase?.id)?.fournisseur_id).toBeNull();
    expect(withoutSupplier.ready).toBe(false);
    await addControl(f,draft.gamme.id);
    await updateAchatSVC(f.piece, purchase!.id!, { fournisseur_id:"50000000-0000-4000-8000-000000000001" }, f.audit);
    const updated = await confirmQuantity(f,id);
    expect(updated.items.find(i => i.key === "treatment")).toMatchObject({status:"READY",required:true});
    expect(updated.items.filter(item => item.status === "BLOCKED" || (item.required && item.status !== "READY"))).toEqual([]);
    expect(updated.ready).toBe(true);
    expect(updated.gamme_id).toBe(draft.gamme.id);
    expect(updated.sources.operations).toContainEqual(expect.objectContaining({ id: op.id, phase: 20, designation: finishTitle }));
    expect(updated.sources.purchases).toContainEqual(expect.objectContaining({ id: purchase?.id, gamme_operation_id: op.id }));
    const otherOrder = await evaluateOfPreparation(pool, other);
    expect(otherOrder.gamme_id).toBe(f.gamme);
    expect(otherOrder.sources.purchases).not.toContainEqual(expect.objectContaining({ id: purchase?.id }));
    expect((await loadApplicableTechnicalSnapshot(pool, f.piece)).gamme_id).toBe(f.gamme);
    await expect(addAchatSVC(f.piece, body, f.audit)).rejects.toMatchObject({ code: "CONCURRENT_MODIFICATION" });
    expect((await repoListGammeOperations(draft.gamme.id)).filter(operation => operation.phase === 20)).toHaveLength(1);
    await updateAchatSVC(f.piece, purchase!.id!, {
      gamme_operation_id: op.id, preparation_of: { id, expected_updated_at: updated.of.updated_at },
    }, f.audit);
    expect((await pool.query("SELECT count(*)::int AS total FROM public.pieces_techniques_achats WHERE gamme_operation_id=$1", [op.id])).rows[0].total).toBe(1);

    const reviewed = await confirmQuantity(f,id);
    const withSheet = await repoGenerateSelfInspection(id, reviewed.of.updated_at, f.audit);
    await repoSubmitOfTechnicalPreparation({ id, body: { expected_updated_at: withSheet.of.updated_at }, audit: f.audit });
    const submitted = await evaluateOfPreparation(pool, id);
    await repoValidateOfTechnicalPreparation({ id, body: { expected_updated_at: submitted.of.updated_at }, audit: f.audit });
    const frozen = await evaluateOfPreparation(pool, id);
    expect(frozen.of.technical_snapshot_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.gamme_id).toBe(draft.gamme.id);
    await expect(addAchatSVC(f.piece, {
      ...body, preparation_of: { id, expected_updated_at: frozen.of.updated_at },
    }, f.audit)).rejects.toMatchObject({ code: "OF_PREPARATION_LOCKED" });
    expect((await evaluateOfPreparation(pool, id)).of.technical_snapshot_sha256).toBe(frozen.of.technical_snapshot_sha256);
    const executed = (await pool.query("SELECT id::text FROM public.of_operations WHERE of_id=$1 AND phase=20", [id])).rows[0];
    expect(executed?.id).toBeTruthy();
    expect((await readPlanningProcurementTx(pool, id)).entries).toContainEqual(expect.objectContaining({
      kind: "PRESTATION", articleId, operationId: executed.id,
    }));
    const planning = await readCentralSnapshot({
      from: new Date().toISOString(), to: new Date(Date.now() + 7 * 86400000).toISOString(),
      of_id: id, placement: "backlog", limit: 25,
    }, undefined, false);
    expect(planning.tasks).toContainEqual(expect.objectContaining({
      operationId: executed.id, view: "external", readiness: "READY",
    }));
  });

  it("keeps the old routing by choice and inherits machine choices, programming and the improvement flag on the next OF", async () => {
    const f = await seedProductionWorkbenchFixture();
    await pool.query(`UPDATE public.pieces_techniques_operations SET numero_programme='QA-CNC' WHERE gamme_id=$1`, [f.gamme]);
    const machines = [randomUUID(), randomUUID()];
    const oldMachine = randomUUID();
    for (const id of [oldMachine, ...machines]) {
      await pool.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
        VALUES($1,$2,$3,'MILLING','ACTIVE',true,'F',$4,$4)`, [id,`QA-${id}`,`Fraiseuse ${id.slice(0,4)}`,f.audit.user_id]);
    }
    const oldPoste = randomUUID();
    await pool.query(`INSERT INTO public.postes(id,code,label,machine_id,is_active)
      VALUES($1,$2,'Ancien poste',$3,true)`, [oldPoste,`QA-${oldPoste}`,oldMachine]);
    await pool.query(`UPDATE public.pieces_techniques_operations SET machine_id=$2,poste_id=$3 WHERE gamme_id=$1`,
      [f.gamme, oldMachine, oldPoste]);
    const first = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID());
    const [legacy] = await repoListGammeOperations(first.gamme.id);
    expect(legacy.poste_id).toBe(oldPoste);
    const changed = await repoUpdateGammeOperation(first.gamme.id, legacy.id, {
      machine_ids: machines, expected_updated_at: legacy.updated_at,
    }, f.audit);
    expect(changed.poste_id).toBeNull();
    expect(changed.machine_ids).toEqual(machines);
    await expect(repoUpdateGammeOperation(first.gamme.id, legacy.id, {
      machine_family_code: "T", numero_programme: "TURN1", expected_updated_at: changed.updated_at,
    }, f.audit)).rejects.toMatchObject({ code: "MACHINE_FAMILY_MISMATCH" });
    await expect(repoCreateGammeOperation(first.gamme.id, {
      designation: "Sans aucune qualification", type_operation: "FRAISAGE", machine_ids: [], temps_unitaire_minutes: 2,
    }, f.audit)).rejects.toMatchObject({ code: "MACHINE_COST_CENTER_REQUIRED" });
    const lathe = randomUUID();
    await pool.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
      VALUES($1,$2,'Tour QA','TURNING','ACTIVE',true,'T',$3,$3)`, [lathe,`QA-${lathe}`,f.audit.user_id]);
    await expect(repoCreateGammeOperation(first.gamme.id, {
      designation: "Machines incompatibles", type_operation: "FRAISAGE", machine_ids: [machines[0], lathe], temps_unitaire_minutes: 2,
    }, f.audit)).rejects.toMatchObject({ code: "MACHINE_COST_CENTER_REQUIRED" });
    const operation = await repoCreateGammeOperation(first.gamme.id, {
      numero_operation: 20, designation: "Ébauche QA", type_operation: "FRAISAGE",
      cf_id: f.cf, machine_ids: machines, numero_programme: "QA-20",
      temps_preparation_minutes: 5, temps_unitaire_minutes: 2,
      programmation_minutes: 90, amelioration_continue: "Revoir le bridage",
    }, f.audit);
    expect(operation.machine_ids).toEqual(machines);
    expect(operation.machine_names).toHaveLength(2);
    const timestamp = async (id: string) => (await pool.query<{updated_at:string}>(
      "SELECT updated_at::text FROM public.gammes WHERE id=$1", [id],
    )).rows[0].updated_at;
    async function validatePrepared(id: number) {
      const evaluated = await evaluateOfPreparation(pool, id);
      await repoSavePreparationDecisions(id, {
        expected_updated_at: evaluated.of.updated_at,
        version_id: f.version,
        expected_version: evaluated.profile_version,
        decisions: {
          material: { mode: "REQUIRED" },
          treatment: { mode: "NOT_REQUIRED", reason: "Aucun traitement prévu" },
          subcontract: { mode: "NOT_REQUIRED", reason: "Fabrication interne" },
        },
      }, f.audit);
      const reviewed = await confirmQuantity(f,id);
      expect(reviewed.items.filter(item => item.status === "BLOCKED" || (item.required && item.status !== "READY"))).toEqual([]);
      await repoSubmitOfTechnicalPreparation({
        id, body: { expected_updated_at: reviewed.of.updated_at }, audit: f.audit,
      });
      const submitted = await evaluateOfPreparation(pool, id);
      await repoValidateOfTechnicalPreparation({
        id, body: { expected_updated_at: submitted.of.updated_at }, audit: f.audit,
      });
      return evaluateOfPreparation(pool, id);
    }
    await expect(repoPublishGamme(first.gamme.id, await timestamp(first.gamme.id), f.audit, false)).rejects.toMatchObject({code:"GAMME_NOT_PUBLISHABLE"});
    await addControl(f,first.gamme.id);
    await repoPublishGamme(first.gamme.id, await timestamp(first.gamme.id), f.audit, false);
    const existing = await evaluateOfPreparation(pool, f.ids[0]);
    expect(existing.gamme_id).toBe(f.gamme);
    expect(existing.improvement_flags).toEqual([]);
    expect((await loadApplicableTechnicalSnapshot(pool, f.piece)).gamme_id).toBe(first.gamme.id);
    const oldFrozen = await validatePrepared(f.ids[1]);
    expect(oldFrozen.gamme_id).toBe(f.gamme);
    expect(oldFrozen.of.technical_snapshot_sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = await repoCreateGammeRevision(first.gamme.id, {}, f.audit, randomUUID());
    await repoPublishGamme(second.gamme.id, await timestamp(second.gamme.id), f.audit, true);
    const refreshed = await evaluateOfPreparation(pool, f.ids[0]);
    expect(refreshed.gamme_id).toBe(second.gamme.id);
    expect(refreshed.programming_operations).toContainEqual(expect.objectContaining({ designation: "Ébauche QA", estimated_hours: 1.5, status: "PREPARED" }));
    expect(refreshed.improvement_flags).toEqual([expect.objectContaining({ phase: 20, note: "Revoir le bridage" })]);
    expect(refreshed.resource_preparation).toContainEqual(expect.objectContaining({ phase: 20, issue: null }));
    const retained = await evaluateOfPreparation(pool, f.ids[1]);
    expect(retained.gamme_id).toBe(f.gamme);
    expect(retained.of.technical_snapshot_sha256).toBe(oldFrozen.of.technical_snapshot_sha256);
    const flagId = refreshed.improvement_flags[0].id;
    const frozen = await validatePrepared(f.ids[0]);
    const receipt = await pool.query("SELECT of_id::int FROM public.gamme_improvement_receipts WHERE flag_id=$1", [flagId]);
    expect(receipt.rows).toEqual([{ of_id: f.ids[0] }]);
    expect((await evaluateOfPreparation(pool, f.ids[2])).improvement_flags).toEqual([]);
    expect(frozen.of.technical_snapshot_sha256).toMatch(/^[a-f0-9]{64}$/);
    const planned = await pool.query<{id:string}>(
      "SELECT id::text FROM public.of_operations WHERE of_id=$1 AND phase=20", [f.ids[0]],
    );
    const [qualified] = await readOperationQualifications(pool, [planned.rows[0].id], {});
    expect(qualified.eligible).toEqual(machines.map(id => `machine:${id}`).sort());
    const compatible = (id: string) => assertOperationResourceCompatible({
      tx: pool, of_operation_id: planned.rows[0].id, resource: { machine_id: id, poste_id: null },
    });
    await expect(compatible(machines[0])).resolves.toBeUndefined();
    await expect(compatible(oldMachine)).rejects.toMatchObject({ code: "PLANNING_MACHINE_NOT_SELECTED" });
  });

  it("uses the chosen non-obsolete revision, keeps applicable fallback and requires published historical opt-in", async () => {
    const f = await seedProductionWorkbenchFixture();
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      async function version(status: "BROUILLON" | "APPLICABLE" | "OBSOLETE", futureDays = 0) {
        const id = randomUUID();
        const code = `QA-BOUNDARY-${id}`;
        await tx.query(`INSERT INTO public.piece_technique_versions
          SELECT (jsonb_populate_record(NULL::public.piece_technique_versions,
            to_jsonb(source) || jsonb_build_object('id',$2::text,'indice',$3::text,
              'indice_externe_original',$3::text,'code_metier',$4::text,'code_metier_normalise',$4::text,
              'version_interne',(SELECT COALESCE(max(existing.version_interne),0)+1
                FROM public.piece_technique_versions existing WHERE existing.piece_technique_id=source.piece_technique_id),
              'statut',$5::text,'is_current',false,'date_effet',CURRENT_DATE+$6::int))).*
          FROM public.piece_technique_versions source WHERE source.id=$1::uuid`,
        [f.version, id, id.slice(0, 12), code, status, futureDays]);
        return id;
      }
      const chosen = await version("BROUILLON");
      const obsolete = await version("OBSOLETE");
      const futureDraft = await version("BROUILLON", 1);
      const snapshot = (id: string, historical = false) => loadApplicableTechnicalSnapshot(tx, f.piece, {
        pinned_version_id: id, allow_historical_published: historical,
      });
      expect((await snapshot(chosen)).version_id).toBe(chosen);
      expect((await loadApplicableTechnicalSnapshot(tx, f.piece)).version_id).toBe(f.version);
      await expect(snapshot(obsolete)).rejects.toMatchObject({ code: "VERSION_NOT_APPLICABLE" });
      expect((await snapshot(obsolete, true)).version_id).toBe(obsolete);
      await expect(snapshot(futureDraft)).rejects.toMatchObject({ code: "VERSION_NOT_APPLICABLE" });
      await expect(snapshot(futureDraft, true)).rejects.toMatchObject({ code: "VERSION_NOT_APPLICABLE" });
      // The database permits only one applicable revision per piece.
      await tx.query("UPDATE public.piece_technique_versions SET statut='OBSOLETE' WHERE id=$1::uuid", [f.version]);
      const futurePublished = await version("APPLICABLE", 1);
      await expect(snapshot(futurePublished)).rejects.toMatchObject({ code: "VERSION_NOT_APPLICABLE" });
      expect((await snapshot(futurePublished, true)).version_id).toBe(futurePublished);
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });

  it("reuses the clean legacy template, prefers the explicitly linked revision and repeats improvement feedback on later OFs", async () => {
    const f = await seedProductionWorkbenchFixture();
    const tx = await pool.connect();
    async function attach(classKey: string, original: string, entity: string, linkId: string, role: string) {
      const id = randomUUID(), version = randomUUID(), session = randomUUID();
      await tx.query(`INSERT INTO public.ged_documents(id,code,class_key,title,created_by)
        VALUES($1,$2,$3,'Pièce de recette',$4)`, [id,"QA-"+id,classKey,f.audit.user_id]);
      await tx.query(`INSERT INTO public.ged_upload_sessions(id,class_key,document_id,title,status,sha256,size_bytes,mime_type,original_name,
        created_by,expires_at,scan_status,quarantine_status,scan_provider,signature_version,scan_duration_ms,scan_attempts,scanned_at)
        SELECT $1,$2,$3,'Recette','PUBLISHED',sha256,size_bytes,mime_type,$4,$5,now()+interval '1 day',
        'clean','released','isolated-e2e-scanner','TEST',1,1,now() FROM public.ged_blobs WHERE id='92000000-0000-4000-8000-000000000004'`,
        [session,classKey,id,original,f.audit.user_id]);
      await tx.query(`INSERT INTO public.ged_document_versions(id,document_id,version_number,status,blob_id,original_name,created_by,approved_by,approved_at,published_at,upload_session_id,created_at)
        VALUES($1,$2,1,'APPLICABLE','92000000-0000-4000-8000-000000000004',$3,$4,$4,now(),now(),$5,'2001-01-01')`, [version,id,original,f.audit.user_id,session]);
      await tx.query("UPDATE public.ged_documents SET current_version_id=$2 WHERE id=$1", [id,version]);
      await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by) VALUES($1,$2,$3,$4,$5)`, [id,entity,linkId,role,f.audit.user_id]);
      return { id, version };
    }
    let expectedUpdatedAt: string;
    let exactId: string;
    try {
      await tx.query("BEGIN");
      const legacy = await attach("RELEVE_CONTROLE","Fiche_autocontrole.pdf","PIECE_TECHNIQUE",f.piece,"DOSSIER_TECHNIQUE");
      expect((await evaluateOfPreparation(tx,f.ids[0])).imported_inspection?.id).toBe(legacy.id);
      const exact = await attach("RELEVE_CONTROLE","Contrôles.pdf","PIECE_TECHNIQUE_VERSION",f.version,"FICHE_AUTOCONTROLE");
      const before = await evaluateOfPreparation(tx,f.ids[0]);
      exactId = exact.id;
      expectedUpdatedAt = before.of.updated_at;
      expect(before.imported_inspection?.id).toBe(exact.id);
      expect(before.items.find(i => i.key === "self_inspection")?.status).toBe("READY");
      const scan = await attach("GAMME_DOC","Retour.pdf","PIECE_TECHNIQUE",f.piece,"FICHE_AMELIORATION");
      for (const ofId of f.ids) {
        const data = await evaluateOfPreparation(tx,ofId);
        expect(data.improvement_returns.map(doc => doc.version_id)).toEqual([scan.version]);
        expect(data.items.find(i => i.key === "index_review")?.required).toBe(false);
      }
      const after = await evaluateOfPreparation(tx,f.ids[0]);
      expect(after.source_hash).toBe(before.source_hash);
      // Consolidation re-reads the evidence from the JSONB snapshot after the quality visa.
      const persisted = (await tx.query("SELECT $1::jsonb AS evidence", [JSON.stringify(after.sources)])).rows[0].evidence;
      const snapshotFor = (evidence: unknown) => loadApplicableTechnicalSnapshot(tx, f.piece, {
        pinned_version_id: f.version, preparation_evidence: evidence,
      });
      expect((await snapshotFor(persisted)).sha256).toBe((await snapshotFor(after.sources)).sha256);
      await tx.query("COMMIT");
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
    const reused = await repoGenerateSelfInspection(f.ids[0],expectedUpdatedAt,f.audit);
    expect(reused.imported_inspection?.id).toBe(exactId);
    expect(reused.sheet).toBeNull();
  });
});
