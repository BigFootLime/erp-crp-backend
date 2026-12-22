import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { PREPARATION_RULES_VERSION } from "../domain/preparation-rules";
import { repoCreateMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import type { AuditContext } from "./production.repository";
import { randomUUID } from "node:crypto";

type ReworkPosition={id:string;lot_id:string;qty:number;src:string;magasin:string};
export type ReworkContext={
  id:number; article:string; sourceArticle:string; sourceVersion:string; targetVersion:string;
  gamme:string; positions:ReworkPosition[]; audit:AuditContext; key:string; minutes:number; reason:string;
};
function stale():never{
  throw new HttpError(409,"INDEX_REWORK_UNAVAILABLE","Vérifiez la préparation, le plan et les lots avant de créer la reprise.");
}

// Called only after locking the entire source version and checking its positions.
// A draft is not a declaration of work or a quality decision.
export async function createIndexReworkTx(tx:PoolClient, input:ReworkContext){
  const {audit,positions,id,minutes}=input;
  const total=positions.reduce((q,p)=>q+p.qty,0);
  if(!audit.user_id || !Number.isSafeInteger(total) || total<=0 || !Number.isSafeInteger(minutes) ||
     minutes<1 || minutes>525600 || !input.reason.trim() || input.targetVersion===input.sourceVersion)stale();
  const key=randomUUID();
  const numero=await generateTransactionalBusinessCode(tx,{prefix:"OF"});
  const detail=(await tx.query<{
    piece:string;designation:string;code:string;client:string;previous:string;target:string;needed:number;original:string;
  }>(`SELECT p.id piece,a.designation,a.code,c.client_code AS client,v.indice AS target,old.indice AS previous,
     o.quantite_lancee::float8 needed,o.numero AS original
     FROM public.ordres_fabrication o
     JOIN public.pieces_techniques p ON p.id=o.piece_technique_id AND p.deleted_at IS NULL
     JOIN public.articles a ON a.id=o.article_id AND a.id=p.article_id AND a.piece_technique_id=p.id AND a.is_active
     JOIN public.articles sa ON sa.id=$4 AND upper(trim(sa.unite))=upper(trim(a.unite))
     JOIN public.piece_technique_versions v ON v.id=$2 AND v.piece_technique_id=p.id AND v.statut='APPLICABLE' AND v.is_current
     JOIN public.piece_technique_versions old ON old.id=$3 AND old.piece_technique_id=sa.piece_technique_id
     LEFT JOIN public.clients c ON c.client_id=p.client_id
     WHERE o.id=$1 AND o.article_id=$5 AND o.statut='BROUILLON' AND o.technical_snapshot_sha256 IS NULL
       AND o.parent_of_id IS NULL AND o.quantite_lancee>0 AND o.technical_readiness<>'VALIDATED'
       AND (v.date_effet IS NULL OR v.date_effet<=CURRENT_DATE)
       AND EXISTS(SELECT FROM public.gammes g WHERE g.id=$6 AND g.piece_technique_version_id=v.id AND g.statut IN ('APPLICABLE','BROUILLON','EN_VALIDATION'))
       AND NOT EXISTS(SELECT FROM public.stock_reservations r WHERE r.of_id=o.id AND r.status='ACTIVE' AND r.source_type<>'COMMANDE_LIGNE')
       AND NOT EXISTS(
         SELECT FROM public.ordres_fabrication x WHERE x.parent_of_id=o.id AND x.statut<>'ANNULE'
         AND x.structure_path LIKE 'index-rework/%')
     FOR UPDATE OF o FOR SHARE OF p,a,sa,v,old`,[id,input.targetVersion,input.sourceVersion,input.sourceArticle,input.article,input.gamme])).rows[0];
  if(!detail)stale();
  const lots=(await tx.query(`SELECT l.id,l.lot_code,l.mp_reference,l.tr_reference,
    CASE WHEN l.origin_stock_scope='OLD' THEN 'OLD' ELSE COALESCE(l.source_scope,l.stock_scope,'NEW') END AS scope,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('type',r.reference_type,'value',r.reference_value)
      ORDER BY r.reference_type,r.reference_value) FROM public.stock_lot_trace_references r WHERE r.lot_id=l.id),'[]') refs,
    ARRAY(SELECT DISTINCT o.numero FROM public.of_output_lots ol JOIN public.ordres_fabrication o ON o.id=ol.of_id WHERE ol.lot_id=l.id) AS orders
    FROM public.lots l WHERE l.id=ANY($1::uuid[]) AND l.article_id=$2 AND l.piece_technique_version_id=$3
      AND l.lot_status='LIBERE' AND (l.expiry_at IS NULL OR l.expiry_at>CURRENT_DATE) ORDER BY l.id FOR UPDATE`,
    [positions.map(p=>p.lot_id),input.sourceArticle,input.sourceVersion])).rows;
  if(lots.length!==new Set(positions.map(p=>p.lot_id)).size)stale();
  const data={...detail,minutes,total,key,gamme:input.gamme,reason:input.reason,from:input.sourceVersion,to:input.targetVersion,
    lots:lots.map(l=>({...l,quantity:positions.filter(p=>p.lot_id===l.id).reduce((q,p)=>q+p.qty,0)}))};
  const child=(await tx.query<{id:number}>(`INSERT INTO public.ordres_fabrication(
    numero,client_id,article_id,piece_technique_id,commande_id,commande_ligne_id,affaire_id,parent_of_id,root_of_id,generation_level,
    structure_path,quantity_per_parent,quantity_cumulative,quantite_lancee,statut,priority,priority_origin,technical_preparation,
    preparation_rules_version,created_by,updated_by)
    SELECT $2,client_id,article_id,piece_technique_id,commande_id,commande_ligne_id,affaire_id,id,COALESCE(root_of_id,id),generation_level+1,
      $3,1,1,$4,'BROUILLON',priority,priority_origin,
      jsonb_build_object('selected_version_id',$5::text,'version_selection_mode','MANUAL','selected_gamme_id',$6::jsonb->>'gamme','index_rework',$6::jsonb),$7,$8,$8
    FROM public.ordres_fabrication WHERE id=$1 RETURNING id::int`,
    [id,numero,"index-rework/"+id+"/"+key,total,input.targetVersion,JSON.stringify(data),PREPARATION_RULES_VERSION,audit.user_id])).rows[0];
  if(!child)stale();
  const movements:string[]=[];
  for(const pos of positions){
    const command=input.key+":"+pos.id;
    const draft=await repoCreateMovement({movement_type:"OUT",source_document_type:"OF_INDEX_REWORK",
      source_document_id:String(child.id),reason_code:"INDEX_REWORK",notes:numero+" · "+input.reason,idempotency_key:command+":create",
      lines:[{article_id:input.sourceArticle,lot_id:pos.lot_id,src_magasin_id:pos.magasin,src_emplacement_id:Number(pos.src),qty:pos.qty}]},
      audit,{client:tx,trusted_source_flow:true});
    const posted=await repoPostMovement(draft.movement.id,{},audit,command+":post",tx);
    if(posted?.movement.status!=="POSTED")stale();
    movements.push(draft.movement.id);
  }
  if((await tx.query("SELECT FROM public.stock_batches WHERE lot_id=ANY($1::uuid[]) AND qty_total<>0",[lots.map(l=>l.id)])).rowCount)stale();
  await tx.query(`UPDATE public.ordres_fabrication SET technical_readiness='INCOMPLETE',
    technical_submitted_at=NULL,technical_submitted_by=NULL,updated_at=clock_timestamp(),updated_by=$2,
    technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object('index_rework_child',$3::int,'selected_version_id',$4::text,'version_selection_mode','MANUAL')
    WHERE id=$1`,[id,audit.user_id,child.id,input.targetVersion]);
  return {child:child.id,numero,detail:data,movements};
}
