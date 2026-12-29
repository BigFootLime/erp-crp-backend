import { readOrderRows } from './of-scoped-rows.repository';
import {createHash} from "node:crypto";
import type {PoolClient} from "pg";
import pool from "../../../config/database";
import {HttpError} from "../../../utils/httpError";
import {withRealtimeOutboxTransaction} from "../../../shared/realtime/realtime-outbox-transaction";
import {evaluateDossier,type DossierFacts,type DossierOperation} from "../domain/of-dossier";
import {evaluateOfPreparation,preparationAudit} from "./production-preparation.repository";
import type {AuditContext} from "./production.repository";
import {readForecastState} from '../../planning/repository/planning-forecast.repository';
import {earliestReplenishmentTarget,readReplenishmentPlanningTargets} from '../../planning/repository/planning-replenishment-targets.repository';
import { pendingOfDocumentReview, readCurrentOfDocuments } from "./of-dossier-documents.repository";
import { COMMITTED_OPERATION_JOINS } from "./of-operation-progress.sql";
import { assemblySnapshotSql } from "./assembly-output.repository";

export type DossierDb=Pick<PoolClient,"query">;
export async function materialWorkflowEnabled(tx:DossierDb=pool) {
  return (await tx.query<{enabled:boolean}>("SELECT enabled FROM public.app_feature_flags WHERE key='PRODUCTION_MATERIAL_WORKFLOW'")).rows[0]?.enabled===true;
}
async function dossierWorkflow(tx: DossierDb, id: number) {
  const material = await materialWorkflowEnabled(tx);
  const assembly = !material && (await tx.query<{ assembly: boolean }>(
    `SELECT ${assemblySnapshotSql("o")} AS assembly FROM public.ordres_fabrication o WHERE o.id=$1`, [id],
  )).rows[0]?.assembly === true;
  return { material, assembly };
}
async function readDossierFactsTx(tx: DossierDb, ids: readonly number[]) {
  const rowsByOrder = await readOrderRows(tx, ids, id => `SELECT o.id::bigint::int,o.statut::text AS status,o.technical_readiness,o.technical_snapshot_sha256,
    o.piece_technique_version_id::text,o.quantite_lancee::float8,o.updated_at::text,o.numero,
    ${assemblySnapshotSql("o")} AS assembly_dossier,
    CASE WHEN cc.order_type='INTERNE' THEN NULL ELSE cl.delai_client::text END AS customer_due,
    CASE WHEN cc.order_type='INTERNE' THEN COALESCE(cl.delai_interne,cl.delai_client)::text ELSE cl.delai_interne::text END AS internal_due,o.date_lancement_reelle::text,o.date_fin_reelle::text,o.preparation_rules_version
    FROM public.ordres_fabrication o LEFT JOIN public.commande_client cc ON cc.id=o.commande_id
    LEFT JOIN public.commande_ligne cl ON cl.id=o.commande_ligne_id WHERE o.id=${id}`);
  const operationsByOrder = await readOrderRows<DossierOperation>(tx, ids, id => `SELECT p.id::text,p.phase,p.designation AS label,p.status::text,
    p.tp::float8 AS setup,p.tf_unit::float8 AS unit,p.qte::float8 AS base,p.coef::float8 AS coefficient,
    (e.count>0 OR ext.committed_start IS NOT NULL) AS planned,
    COALESCE(e.start_ts,ext.committed_start)::text AS start,COALESCE(e.end_ts,ext.committed_end)::text AS end,
    COALESCE(e.resource,CASE WHEN ext.committed_start IS NOT NULL THEN 'Sous-traitant' END) AS resource
    FROM public.of_operations p
    ${COMMITTED_OPERATION_JOINS}
    WHERE p.of_id=${id} AND(p.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=p.revision_id AND r.statut='ACTIVE'))
    ORDER BY p.phase,p.id`);
  const validationsByOrder = await readOrderRows<{
    id: string; source_hash: string; decided_at: string; decided_by: string;
    invalidated_at: string | null; invalidation_reason: string | null;
  }>(tx, ids, id => `SELECT id::text,source_hash,decided_at::text,decided_by,invalidated_at::text,invalidation_reason
    FROM public.of_dossier_validations WHERE of_id=${id} ORDER BY (invalidated_at IS NULL) DESC,decided_at DESC,id DESC LIMIT 1`);
  return (id: number) => {
    const row = rowsByOrder(id)[0];
    if (!row) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");
    const operations = operationsByOrder(id);
    const validation = validationsByOrder(id)[0] ?? null;
    const facts:DossierFacts={id,status:row.status,technicalReadiness:row.technical_readiness,technicalHash:row.technical_snapshot_sha256,
      revision:row.piece_technique_version_id,quantity:row.quantite_lancee,operations};
    const dossier=evaluateDossier(facts,validation);
    const version=createHash("sha256").update(JSON.stringify([row.updated_at,dossier.sourceHash,operations.map(o=>[o.id,o.start,o.end,o.status]),validation])).digest("hex");
    return {row,operations,validation,dossier,version};
  };
}

// Same technical checks and version as the full dossier. Forecast, replenishment
// dates and preparation warnings are display data, outside the material contract.
export async function readMaterialDossiersTx(tx: DossierDb, ids: readonly number[]) {
  const facts = await readDossierFactsTx(tx, ids);
  return (id: number) => {
    const { row, operations, dossier, version, validation } = facts(id);
    return { number:row.numero, quantity:row.quantite_lancee, executionStatus:row.status,
      status:dossier.status, operations, version,
      // Exclude the generic touch timestamp: a new segment on the next
      // machine also touches the OF, even when the saw's inputs are unchanged.
      debitFacts: { id, number:row.numero, execution:row.status, readiness:row.technical_readiness,
        definition:dossier.sourceHash, status:dossier.status, validation, rules:row.preparation_rules_version,
        due:row.customer_due, internalDue:row.internal_due, launch:row.date_lancement_reelle, end:row.date_fin_reelle },
    };
  };
}

export async function readOfDossierTx(tx:DossierDb,id:number) {
  const { row, operations, validation, dossier, version } = (await readDossierFactsTx(tx, [id]))(id);
  const ends=operations.flatMap(o=>o.end?[o.end]:[]).sort((a,b)=>Date.parse(a)-Date.parse(b));
  const starts=operations.flatMap(o=>o.start?[o.start]:[]).sort((a,b)=>Date.parse(a)-Date.parse(b));
  const forecast=(await tx.query<{end:string|null;issues:string[]}>(`SELECT CASE WHEN count(*) FILTER(WHERE p.status::text<>'DONE' AND t.forecast_end IS NULL)=0 THEN max(t.forecast_end)::text ELSE NULL END AS end,
    COALESCE((SELECT jsonb_agg(DISTINCT issue) FROM public.planning_tasks ft JOIN public.of_operations fp ON fp.id=ft.operation_id
      CROSS JOIN LATERAL jsonb_array_elements_text(ft.forecast_issues) issue WHERE fp.id=ANY($1::uuid[])),'[]'::jsonb) AS issues
    FROM public.planning_tasks t JOIN public.of_operations p ON p.id=t.operation_id WHERE p.id=ANY($1::uuid[])`,[operations.map(o=>o.id)])).rows[0];
  // The anticipated contract target is display/planning evidence, not a new AR.
  // Read it on the same snapshot; committed slots and dossier fingerprint stay intact.
  const replenishmentTarget=(await readReplenishmentPlanningTargets(tx,[id])).get(id);
  const internalDue=replenishmentTarget ? earliestReplenishmentTarget(row.internal_due,replenishmentTarget) : row.internal_due;
  const warnings = row.preparation_rules_version == null ? [] : (await evaluateOfPreparation(tx,id)).warnings;
  return {enabled:true,assemblyDossier:row.assembly_dossier===true,ofId:id,number:row.numero,version,executionStatus:row.status,technicalReadiness:row.technical_readiness,
    quantity:row.quantite_lancee,...dossier,warnings,validation,operations,forecastState:await readForecastState(tx),forecastIssues:forecast?.issues??[],
    dates:{customerDue:row.customer_due,internalDue,committedStart:starts[0]??null,committedEnd:ends.at(-1)??null,
      forecastEnd:forecast?.end??null,actualStart:row.date_lancement_reelle,actualEnd:row.date_fin_reelle}};
}
// The explicit review has its own optimistic token. Material coverage and the
// frozen technical definition retain their existing fingerprints.
export async function readReviewDossierTx(tx:DossierDb,id:number) {
  const dossier=await readOfDossierTx(tx,id);
  const ofDocuments=await readCurrentOfDocuments(tx,id);
  const version=ofDocuments.length
    ? createHash("sha256").update(JSON.stringify([dossier.version,ofDocuments])).digest("hex")
    : dossier.version;
  return {...dossier,ofDocuments,version};
}
export async function repoOfDossier(id:number) {
  const tx=await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const workflow = await dossierWorkflow(tx, id);
    const result = workflow.material || workflow.assembly
      ? await readReviewDossierTx(tx, id)
      : { enabled: false as const };
    await tx.query("COMMIT");
    return result;
  } catch(error) {await tx.query("ROLLBACK");throw error;} finally {tx.release();}
}
export async function completePreparedDossierTx(tx:DossierDb,id:number,audit:AuditContext,current?:Awaited<ReturnType<typeof readReviewDossierTx>>) {
  const initialValidation=!current;
  current ??= await readReviewDossierTx(tx,id);
  if (initialValidation && pendingOfDocumentReview(current.invalidationReason))
    throw new HttpError(409,"DOSSIER_CHANGED","Relisez les documents de l’OF et revalidez le dossier.");
  if (!current.operations.length) throw new HttpError(422,'GAMME_REQUIRED','Le dossier doit contenir au moins une opération.');
    if(!current.canComplete) throw new HttpError(409,"DOSSIER_INCOMPLETE","Validez la définition technique avant de passer le dossier à Complet.",{blockers:current.blockers});
    const preparation=await evaluateOfPreparation(tx,id);
    if(!preparation.ready) throw new HttpError(409,"DOSSIER_TECHNICAL_CHANGED","La préparation technique doit être revue.",{items:preparation.items});
    if(current.status!=="COMPLETE"){
      await tx.query("UPDATE public.of_dossier_validations SET invalidated_at=COALESCE(invalidated_at,now()),invalidation_reason=COALESCE(invalidation_reason,'Nouvelle validation du dossier.') WHERE of_id=$1 AND invalidated_at IS NULL",[id]);
      await tx.query(`INSERT INTO public.of_dossier_validations(of_id,source_hash,planning_revision,evidence,decided_by,decided_at)
        SELECT $1,$2,revision,$3::jsonb,$4,clock_timestamp() FROM public.planning_central_settings WHERE singleton`,[id,current.sourceHash,JSON.stringify({
          ofDocuments:current.ofDocuments,ofDocumentRevision:preparation.of.version_id,planning:current.planning,operations:current.operations,preparationHash:preparation.source_hash,rulesVersion:preparation.rules_version,warnings:preparation.warnings}),audit.user_id]);
      // Never changes execution status or actual dates.
      await preparationAudit(tx,audit,id,"production.of.dossier.complete",{sourceHash:current.sourceHash,operations:current.planning.total,
        documentVersions:current.ofDocuments.map(file=>file.version_id)});
    }
  return readReviewDossierTx(tx,id);
}

export async function repoCompleteOfDossier(id:number,body:{expectedVersion:string;idempotencyKey:string;materialReviewVersion?:string},audit:AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(),async tx=>{
    // Same lock order as central planning: planning revision before the OF.
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    await tx.query("SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",[id]);
    const workflow = await dossierWorkflow(tx, id);
    if (!workflow.material && !workflow.assembly) throw new HttpError(409,"MATERIAL_WORKFLOW_DISABLED","Le parcours matière n’est pas activé.");
    const payloadHash=createHash("sha256").update(JSON.stringify([id,body.expectedVersion,...(body.materialReviewVersion?[body.materialReviewVersion]:[])])).digest("hex");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[body.idempotencyKey]);
    const replay=(await tx.query("SELECT * FROM public.of_material_commands WHERE idempotency_key=$1::uuid",[body.idempotencyKey])).rows[0];
    if(replay){
      if(replay.actor_id!==audit.user_id||Number(replay.of_id)!==id||replay.command_type!=="COMPLETE"||replay.payload_hash!==payloadHash)
        throw new HttpError(409,"IDEMPOTENCY_KEY_REUSED","Cette action a déjà été utilisée avec un autre contenu.");
      return replay.response;
    }
    const current=await readReviewDossierTx(tx,id);
    if(current.version!==body.expectedVersion) throw new HttpError(409,"DOSSIER_CHANGED","Le dossier a changé. Relis ses conséquences avant de valider.");
    const response={...await completePreparedDossierTx(tx,id,audit,current),materialDrafts:[]};
    await tx.query("INSERT INTO public.of_material_commands(idempotency_key,actor_id,of_id,command_type,payload_hash,response) VALUES($1::uuid,$2,$3,'COMPLETE',$4,$5::jsonb)",[body.idempotencyKey,audit.user_id,id,payloadHash,JSON.stringify(response)]);
    return response;
  });
}
