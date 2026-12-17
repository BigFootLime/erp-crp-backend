import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import pool from "../../../config/database"
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction"
import { HttpError } from "../../../utils/httpError"
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository"
import type { AuditContext } from "../../pieces-techniques/repository/pieces-techniques.repository"
import { computeLabourCost, computeOperationTimes, hoursToMinutes, minutesToHours, normalizeProgramNumber } from "../../methodes/domain/methodes-policy"
import type { WorkshopDecision, WorkshopInput } from "../validators/workshop.validators"
import { pieceOperationSource } from "./workshop-settings.sql"

type Target = { gammeId:string; operationId:string; canRevise:boolean }
type Output = { updated:number[]; operation_id:string; replayed:boolean }
type Candidate = {
  id:string; of_id:number; number:string; phase:number; statut:string; blocker:string|null
  planned:boolean; updated_at:string; of_updated_at:string; tp:number; tf_unit:number
  numero_programme:string|null; consignes:string|null; previous:unknown
}

const hash = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const stale = () => new HttpError(409,"WORKSHOP_PREVIEW_STALE","La pièce ou sa fabrication a changé. Vérifiez à nouveau les phases proposées.")

async function prepare(tx:PoolClient, target:Target, input:WorkshopInput, lock:boolean) {
  const {gammeId,operationId,canRevise} = target
  const source = (await tx.query<{
    id:string; piece_id:string; version_id:string; phase:number; type:string; designation:string
    requires_program:boolean; rate:number|null; qte:number; coef:number; previous:{packaging_policy?: WorkshopInput["packaging_policy"]}|null
    tp:number; tf_unit:number; updated_at:string; settings_at:string|null; instruction:string|null; program:string|null
  }>(`SELECT op.id::text, op.piece_technique_id::text AS piece_id, v.id::text AS version_id,
      op.phase,op.type_operation AS type,op.designation, family.programme_requis AS requires_program,
      op.taux_horaire::float8 AS rate, op.qte::float8, op.coef::float8, op_workshop.settings AS previous,
      op.tp::float8,op.tf_unit::float8,op.updated_at::text,op_workshop.updated_at::text AS settings_at,
      op.consignes AS instruction,op.numero_programme AS program
     FROM ${pieceOperationSource("op")}
     JOIN public.gammes g ON g.id=op_source.gamme_id
     JOIN public.piece_technique_versions v ON v.id=g.piece_technique_version_id AND v.piece_technique_id=op_source.piece_technique_id
     LEFT JOIN public.production_machine_families family ON family.code=op.machine_family_code
     WHERE g.id=$1::uuid AND op_source.id=$2::uuid AND g.statut='APPLICABLE' AND g.is_current
       AND v.statut='APPLICABLE' AND v.is_current
     ${lock ? "FOR UPDATE OF op_source,g" : ""}`, [gammeId,operationId])).rows[0]
  if (!source) throw new HttpError(409,"WORKSHOP_CURRENT_VERSION_REQUIRED","Utilisez la gamme applicable de la version courante de la pièce.")
  if (input.source_revision !== undefined && input.source_revision !== (source.updated_at ?? "")+"/"+(source.settings_at ?? ""))
    throw new HttpError(409,"WORKSHOP_SOURCE_CHANGED","La phase de la pièce a changé depuis son ouverture. Rouvrez ses réglages et vérifiez les nouvelles valeurs.")
  const program = normalizeProgramNumber(input.numero_programme)
  if (source.requires_program && !program) throw new HttpError(422,"PROGRAM_NUMBER_REQUIRED","Indiquez le numéro de programme.")
  if (input.packaging_policy && source.type !== "EMBALLAGE")
    throw new HttpError(422,"PACKAGING_OPERATION_REQUIRED","Seule une phase d’emballage définit les sachets.")
  const tp = hoursToMinutes(source.tp) === input.temps_preparation_minutes ? source.tp : minutesToHours(input.temps_preparation_minutes)
  const tf = hoursToMinutes(source.tf_unit) === input.temps_unitaire_minutes ? source.tf_unit : minutesToHours(input.temps_unitaire_minutes)
  const time = computeOperationTimes({temps_preparation:tp,temps_unitaire:tf,quantite_base:source.qte??1,coefficient:source.coef??1})
  if (time.temps_final <= 0) throw new HttpError(422,"WORKSHOP_TIME_REQUIRED","Saisissez un temps de préparation ou un temps unitaire.")
  const values = { tp,tf_unit:tf,consignes:input.consignes || null,numero_programme:program,
    temps_fabrication:time.temps_fabrication,temps_total:time.temps_final,cout_mo:computeLabourCost(time.temps_final,source.rate)??0 }
  const packaging = input.packaging_policy ?? source.previous?.packaging_policy
  // A change in the number of pieces per bag must not also round historical
  // machining times, replace a local instruction or clear an existing program.
  const onlyPackaging = !!input.packaging_policy && source.type==="EMBALLAGE" &&
    source.tp===tp && source.tf_unit===tf && (source.instruction?.trim()||null)===values.consignes &&
    normalizeProgramNumber(source.program)===values.numero_programme
  const settings = {values,...(packaging ? {packaging_policy:packaging} : {})}
  const phases = canRevise ? (await tx.query<Candidate>(`
    SELECT phase.id::text, fab.id::int AS of_id, fab.numero AS number,phase.phase,fab.statut::text,
      phase.updated_at::text, fab.updated_at::text AS of_updated_at,phase.tp::float8,phase.tf_unit::float8,
      phase.numero_programme, CASE WHEN (changes.settings->'values') ? 'consignes' THEN changes.settings#>>'{values,consignes}'
        ELSE COALESCE(phase.notes,frozen.value->>'consignes') END AS consignes,
      changes.settings AS previous,
      EXISTS(SELECT 1 FROM public.planning_events e WHERE e.of_operation_id=phase.id AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS planned,
      CASE
        WHEN phase.status NOT IN ('TODO','READY') OR phase.started_at IS NOT NULL OR phase.ended_at IS NOT NULL
          OR EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.operation_id=phase.id)
          OR EXISTS(SELECT 1 FROM public.of_time_logs t WHERE t.of_operation_id=phase.id)
          OR EXISTS(SELECT 1 FROM public.production_quantity_declarations q WHERE q.operation_id=phase.id)
          OR EXISTS(SELECT 1 FROM public.production_material_debits debit WHERE debit.operation_id=phase.id)
          OR EXISTS(SELECT 1 FROM public.of_operation_visas visa WHERE visa.of_operation_id=phase.id AND visa.revoked_at IS NULL)
          OR EXISTS(SELECT 1 FROM public.planning_events e WHERE e.of_operation_id=phase.id AND e.archived_at IS NULL AND e.status IN ('IN_PROGRESS','DONE'))
        THEN 'Phase déjà commencée ou visée'
        WHEN EXISTS(SELECT 1 FROM public.subcontract_work_packages pkg WHERE pkg.of_operation_id=phase.id AND pkg.status<>'CANCELLED')
        THEN 'Sous-traitance déjà engagée'
        WHEN EXISTS(SELECT 1 FROM public.production_machining_group_members m WHERE m.of_id=fab.id AND m.active)
        THEN 'Usinage lié à un autre OF'
        WHEN EXISTS(SELECT 1 FROM public.production_consolidations g WHERE g.producer_of_id=fab.id AND g.state='ACTIVE')
          OR EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id=fab.id AND a.state='ACTIVE')
        THEN 'OF consolidé'
        ELSE NULL END AS blocker
    FROM public.of_operations phase JOIN public.ordres_fabrication fab ON fab.id=phase.of_id
    LEFT JOIN public.workshop_operation_settings changes ON changes.of_operation_id=phase.id
    LEFT JOIN LATERAL(SELECT value FROM jsonb_array_elements(fab.technical_snapshot#>'{preparation_evidence,operations}')
      WHERE value->>'id'=phase.source_piece_operation_id::text LIMIT 1) frozen ON true
    WHERE phase.source_piece_operation_id=$1::uuid AND fab.piece_technique_id=$2::uuid AND fab.piece_technique_version_id=$3::uuid
      AND (phase.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rev WHERE rev.id=phase.revision_id AND rev.statut='ACTIVE'))
      AND fab.statut IN ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE')
    ORDER BY fab.id,phase.id ${lock ? "FOR UPDATE OF fab,phase" : ""}`,[operationId,source.piece_id,source.version_id])).rows : []
  const preview = { expected_version:hash({source,settings,phases,onlyPackaging}),can_revise:canRevise,only_packaging:onlyPackaging,
    phases:phases.map(row=>({id:row.id,of_id:row.of_id,number:row.number,phase:row.phase,statut:row.statut,
      planned:row.planned,blocker:row.blocker,temps_preparation_minutes:hoursToMinutes(row.tp),
      temps_unitaire_minutes:hoursToMinutes(row.tf_unit),consignes:row.consignes,numero_programme:row.numero_programme})) }
  return {source,settings,preview,phases}
}

export async function previewWorkshopSettings(target:Target, input:WorkshopInput) {
  const tx=await pool.connect()
  try { return (await prepare(tx,target,input,false)).preview }
  finally { tx.release() }
}

export async function changeWorkshopSettings(target:Target, input:WorkshopDecision, command:string, audit:AuditContext) {
  if (input.operation_ids.length && !target.canRevise) throw new HttpError(403,"OF_CAPABILITY_REQUIRED","L’habilitation de révision des OF est requise.")
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const fingerprint=hash({target:{gammeId:target.gammeId,operationId:target.operationId},input})
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["workshop:"+command])
    const replay=(await tx.query<{user_id:number;command_hash:string;result:Output}>(
      "SELECT user_id::int,command_hash,result FROM public.workshop_operation_commands WHERE id=$1::uuid",[command])).rows[0]
    if(replay) {
      if(replay.user_id!==audit.user_id || replay.command_hash!==fingerprint)
        throw new HttpError(409,"IDEMPOTENCY_KEY_REUSED","Cette confirmation appartient à une autre modification.")
      return {...replay.result,replayed:true}
    }
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE")
    const {source,settings,preview,phases}=await prepare(tx,target,input,true)
    if(input.expected_version!==preview.expected_version) throw stale()
    const ids=new Set(input.operation_ids)
    const selected=phases.filter(row=>ids.has(row.id))
    if(selected.length!==ids.size || selected.some(row=>row.blocker)) throw stale()
    const values=settings.values
    const params=[JSON.stringify(settings),input.reason,audit.user_id]
    await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(settings,reason,updated_by,piece_operation_id)
      VALUES($1::jsonb,$2,$3,$4::uuid) ON CONFLICT(piece_operation_id) DO UPDATE SET
      settings=existing.settings || EXCLUDED.settings,reason=EXCLUDED.reason,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [...params,target.operationId])
    for(const phase of selected) {
      if(preview.only_packaging) {
        await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(settings,reason,updated_by,of_operation_id)
          VALUES(jsonb_build_object('packaging_policy',$1::jsonb),$2,$3,$4::uuid)
          ON CONFLICT(of_operation_id) DO UPDATE SET settings=existing.settings||EXCLUDED.settings,
          reason=EXCLUDED.reason,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
          [JSON.stringify(settings.packaging_policy),input.reason,audit.user_id,phase.id])
        await tx.query("UPDATE public.ordres_fabrication SET updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1",[phase.of_id,audit.user_id])
        continue
      }
      const updated=await tx.query(`UPDATE public.of_operations SET tp=$2,tf_unit=$3,
        temps_fabrication_planned=round($3::numeric*qte*coef,4),temps_total_planned=round($2::numeric+round($3::numeric*qte*coef,4),3),
        numero_programme=$4,notes=$5,updated_at=clock_timestamp()
        WHERE id=$1::uuid AND status IN ('TODO','READY') AND started_at IS NULL AND ended_at IS NULL`,
        [phase.id,values.tp,values.tf_unit,values.numero_programme,values.consignes])
      if(updated.rowCount!==1)throw stale()
      await tx.query(`INSERT INTO public.workshop_operation_settings(settings,reason,updated_by,of_operation_id)
        VALUES($1::jsonb,$2,$3,$4::uuid) ON CONFLICT(of_operation_id) DO UPDATE SET
        settings=EXCLUDED.settings,reason=EXCLUDED.reason,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
        [...params,phase.id])
      await tx.query(`UPDATE public.of_dossier_validations SET invalidated_at=clock_timestamp(),invalidation_reason=$2
        WHERE of_id=$1 AND invalidated_at IS NULL`,[phase.of_id,"Consignes ou temps de la phase "+phase.phase+" modifiés sur confirmation."])
      await tx.query("UPDATE public.ordres_fabrication SET updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1",[phase.of_id,audit.user_id])
    }
    const result:Output={operation_id:source.id,updated:selected.map(row=>row.of_id),replayed:false}
    const logged=await repoInsertAuditLog({tx,user_id:audit.user_id,ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,
      os:audit.os,browser:audit.browser,body:{event_type:"ACTION",action:"gammes.operations.workshop",entity_type:"gamme_operation",
      entity_id:target.operationId,path:audit.path,page_key:audit.page_key,client_session_id:audit.client_session_id,
      details:{command,reason:input.reason,source,settings,previous_phases:selected,result}}})
    if(!logged)throw new Error("WORKSHOP_AUDIT_FAILED")
    await tx.query("INSERT INTO public.workshop_operation_commands(id,user_id,command_hash,result) VALUES($1::uuid,$2,$3,$4::jsonb)",
      [command,audit.user_id,fingerprint,JSON.stringify(result)])
    return result
  })
}
