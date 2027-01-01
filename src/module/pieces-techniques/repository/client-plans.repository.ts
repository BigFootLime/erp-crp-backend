import type { PoolClient } from "pg"
import { createHash } from "node:crypto"
import { COMMANDE_LIGNE_STATUS_SQL } from "../../commande-client/workflow/commande-ligne-status.sql"
import { HttpError } from "../../../utils/httpError"
import { RETURN_AWARE_STOCK_SQL } from "../../stock/repository/customer-return-availability.sql"
import type { PieceTechniqueVersionRow } from "./versions.repository"
import type { Review } from "../validators/client-plans"

function conflict(message:string): never { throw new HttpError(409,"PLAN_REVIEW",message) }

export async function planBalance(tx:PoolClient,piece:string,target:string) {
  const definition=(await tx.query(`SELECT t.id,t.statut,t.code_metier,t.copied_from_version_id AS source_id,
    t.impact_interchangeabilite AS impact,p.client_id,s.code_metier AS previous_code,s.statut AS source_status,
    r.decisions,r.reviewed_at
    FROM public.piece_technique_versions t JOIN public.pieces_techniques p ON p.id=t.piece_technique_id
    JOIN public.piece_technique_versions s ON s.id=t.copied_from_version_id AND s.piece_technique_id=p.id
    LEFT JOIN public.plan_reviews r ON r.target_id=t.id
    WHERE p.id=$1 AND t.id=$2 AND p.deleted_at IS NULL AND t.client_plan_import`,[piece,target])).rows[0]
  if(!definition) throw new HttpError(404,"PLAN_NOT_FOUND","Plan client introuvable.")
  const source=definition.source_id
  const lots=(await tx.query(`SELECT l.id,l.lot_code,v.indice,v.plan_version,sum(a.qty_available)::float8 AS qty
    FROM public.lots l JOIN ${RETURN_AWARE_STOCK_SQL} a ON a.lot_id=l.id
    JOIN public.piece_technique_versions v ON v.id=l.piece_technique_version_id
    JOIN public.v_technical_stock_compatibility_832 c ON c.stock_version_id=v.id AND c.target_version_id=$1
    WHERE l.lot_status='LIBERE' AND a.managed_in_stock AND a.qty_available>0
    GROUP BY l.id,l.lot_code,v.indice,v.plan_version ORDER BY l.id`,[source])).rows
  const orders=(await tx.query(`SELECT cl.id::text AS line_id,o.id::text AS id,o.numero,cl.quantite::float8 AS qty,cl.piece_technique_version_id AS version_id,
    (cl.quantite-del.sent)::float8 AS remaining,del.boxes,
    COALESCE((SELECT sum(qty_reserved-qty_consumed) FROM public.stock_reservations
      WHERE commande_ligne_id=cl.id AND status='ACTIVE'),0)::float8 AS reserved
    FROM public.commande_ligne cl JOIN public.commande_client o ON o.id=cl.commande_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(bl.quantite) FILTER(WHERE b.statut IN ('SHIPPED','DELIVERED')),0) AS sent,
      string_agg(b.numero,', ' ORDER BY b.numero) FILTER(WHERE b.statut IN ('DRAFT','READY')) AS boxes
      FROM public.bon_livraison_ligne bl JOIN public.bon_livraison b ON b.id=bl.bon_livraison_id WHERE bl.commande_ligne_id=cl.id) del
    WHERE o.client_id=$2 AND cl.quantite>del.sent
      AND ${COMMANDE_LIGNE_STATUS_SQL} NOT IN ('ANNULEE','ANNULE','CLOTUREE','CLOTURE')
    AND (cl.piece_technique_id=$1 OR cl.article_id=(SELECT article_id FROM public.pieces_techniques WHERE id=$1))
    ORDER BY cl.id`,[piece,definition.client_id])).rows
  const jobs=(await tx.query(`SELECT o.id::text,o.numero,o.statut,o.quantite_lancee::float8 AS qty,o.quantite_bonne::float8 AS done
    FROM public.ordres_fabrication o JOIN public.v_technical_stock_compatibility_832 c
    ON c.stock_version_id=COALESCE(o.piece_technique_version_id,NULLIF(o.technical_preparation->>'selected_version_id','')::uuid)
    AND c.target_version_id=$1
    WHERE o.statut::text NOT IN ('CLOTURE','ANNULE','TERMINE') ORDER BY o.id`,[source])).rows
  const agreements=(await tx.query(`SELECT a.*,to_char(a.authorized_on,'YYYY-MM-DD') AS authorized_on,
    coalesce((SELECT sum(used) FROM public.plan_usage u WHERE u.agreement_id=a.id),0)::float8 AS used
    FROM public.plan_agreements a WHERE a.target_id=$1 ORDER BY a.updated_at DESC`,[target])).rows
  const affected=(await tx.query(`SELECT a.id AS agreement_id,o.numero,s.id,s.commande_ligne_id AS line_id,
     (s.qty_reserved-s.qty_consumed)::float8 AS qty,s.qty_prepared::float8 AS prepared,
     (SELECT string_agg(DISTINCT b.numero,', ') FROM public.bon_livraison_ligne_allocations x
      JOIN public.bon_livraison_ligne bl ON bl.id=x.bon_livraison_ligne_id JOIN public.bon_livraison b ON b.id=bl.bon_livraison_id
      WHERE x.reservation_id=s.id AND b.statut IN ('DRAFT','READY')) AS boxes
     FROM public.plan_agreements a JOIN public.plan_reservations p ON p.agreement_id=a.id
     JOIN public.stock_reservations s ON s.id=p.reservation_id JOIN public.commande_client o ON o.id=p.order_id
     WHERE a.target_id=$1 AND s.status='ACTIVE' AND s.qty_reserved>s.qty_consumed ORDER BY s.id`,[target])).rows
  const proof=(await tx.query(`SELECT DISTINCT d.id,d.title FROM public.ged_document_links l
    JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL
    JOIN public.ged_document_versions v ON v.id=d.current_version_id
    JOIN public.ged_upload_sessions u ON u.id=v.upload_session_id AND u.scan_status='clean' AND u.quarantine_status='released'
    WHERE (l.entity_type='PIECE_TECHNIQUE' AND l.entity_id=$1) OR (l.entity_type='PIECE_TECHNIQUE_VERSION' AND l.entity_id=$2)`,[piece,target])).rows
  const fingerprint=createHash("sha256").update(JSON.stringify([source,lots,orders,jobs,definition.reviewed_at,affected,agreements.map(a=>[a.id,a.revision,a.used])])).digest("hex")
  return {definition,lots,orders,jobs,agreements,affected,proof,fingerprint}
}

export async function saveReview(tx:PoolClient,piece:string,target:string,input:Review,actor:number){
  await tx.query("SELECT id FROM public.piece_technique_versions WHERE id=$1 AND piece_technique_id=$2 FOR UPDATE",[target,piece])
  const state=await planBalance(tx,piece,target)
  const {definition:d,orders,jobs,lots}=state
  if(!d.impact) conflict("Ce plan ne nécessite pas de décision active.")
  if(input.fingerprint!==state.fingerprint) conflict("Le bilan a changé. Rechargez-le avant de confirmer.")
  if(input.action==="review"){
    if(orders.some(o=>!input.lines[o.line_id])||jobs.some(j=>!input.jobs[j.id])) conflict("Décidez pour chaque ligne et chaque OF.")
    if(d.statut==="OBSOLETE") conflict("Modifiez les décisions depuis le plan applicable.")
    if(state.agreements.some(a=>!a.revoked_at && a.included_of.some((id:string)=>input.jobs[id] && input.jobs[id]!=="continue")))
      conflict("Retirez l’accord couvrant cet OF avant de changer sa décision.")
    const decisions={lines:Object.fromEntries(orders.map(o=>[o.line_id,input.lines[o.line_id]])),
      jobs:Object.fromEntries(jobs.map(j=>[j.id,input.jobs[j.id]])), snapshot:{lots,orders,jobs}}
    if (d.decisions) {
      // Preserve the original order request if a previous decision switched the line.
      for (const order of decisions.snapshot.orders) {
        const previous=d.decisions.snapshot.orders.find((o:{line_id:string})=>o.line_id===order.line_id)
        if(previous && order.version_id===target) order.original_version_id=previous.original_version_id??previous.version_id
      }
    }
    await tx.query(`INSERT INTO public.plan_reviews(target_id,source_id,decisions,reviewed_by) VALUES($1,$2,$3,$4)
      ON CONFLICT(target_id) DO UPDATE SET decisions=excluded.decisions,reviewed_by=excluded.reviewed_by,reviewed_at=clock_timestamp()`,
      [target,d.source_id,decisions,actor])
    if(d.statut==="APPLICABLE") await applyDecisions(tx,target)
  } else {
    if(!d.decisions) conflict("Validez d’abord le bilan.")
    if(input.action==="revoke"){
      const changed=await tx.query("UPDATE public.plan_agreements SET revoked_at=now(),revision=revision+1,updated_by=$3,updated_at=now() WHERE id=$1 AND target_id=$2 AND revision=$4 AND revoked_at IS NULL",[input.id,target,actor,input.revision])
      if(!changed.rowCount) conflict("Accord déjà retiré ou modifié.")
    } else {
      if(!d.client_id) conflict("Client requis.")
      if(input.proof && !state.proof.some(x=>x.id===input.proof)) conflict("Justificatif non disponible sur ce dossier.")
      if(Object.keys(input.orders).some(id=>!orders.some(o=>o.id===id) && !state.agreements.some(a=>a.id===input.id && id in a.orders))) conflict("Commande hors du périmètre client.")
      if(input.included.some(id=>!jobs.some(j=>j.id===id) || d.decisions.jobs[id]!=='continue')) conflict("OF non admissible.")
      if(input.id){
        // Reservation and shipment writers take this same lock before they use the balance.
        const existing=(await tx.query("SELECT * FROM public.plan_agreements WHERE id=$1 AND target_id=$2 AND revoked_at IS NULL FOR UPDATE",[input.id,target])).rows[0]
        if(!existing) conflict("Accord introuvable ou retiré.")
        const restricted=Object.keys(input.orders).length>0
        const used=(await tx.query("SELECT order_id::text AS id,sum(used)::float8 AS qty FROM public.plan_usage WHERE agreement_id=$1 GROUP BY order_id HAVING sum(used)>0",[input.id])).rows
        if((input.ceiling!=null && used.reduce((sum,n)=>sum+n.qty,0)>input.ceiling) ||
           (restricted && used.some(n=>!(n.id in input.orders) || n.qty>(input.orders[n.id]??Infinity))))
          conflict("Ces restrictions excluent des pièces déjà réservées ou livrées. Retirez l’accord pour bloquer les expéditions restantes.")
        const changed=await tx.query(`UPDATE public.plan_agreements SET authorized_on=$3,note=$4,proof_id=$5,
          ceiling=$8,orders=$9,revision=revision+1,updated_by=$6,updated_at=now()
          WHERE id=$1 AND target_id=$2 AND revision=$7 AND revoked_at IS NULL`,
          [input.id,target,input.date,input.note,input.proof,actor,input.revision,input.ceiling,input.orders])
        if(!changed.rowCount) conflict("Accord déjà retiré ou modifié.")
      } else {
        if(d.statut==="OBSOLETE") conflict("Seul le retrait ou la mise à jour des justificatifs est permis sur ce plan.")
        const agreement=(await tx.query(`INSERT INTO public.plan_agreements(target_id,client_id,authorized_on,note,proof_id,ceiling,orders,included_of,updated_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[target,d.client_id,input.date,input.note,input.proof,input.ceiling,input.orders,input.included,actor])).rows[0]
        for(const lot of lots) await tx.query("INSERT INTO public.plan_lot_limits VALUES($1,$2,$3)",[agreement.id,lot.id,lot.qty])
      }
    }
  }
  await tx.query("INSERT INTO public.plan_events(target_id,actor,action,details) VALUES($1,$2,$3,$4)",[target,actor,input.action,input])
  return planBalance(tx,piece,target)
}

async function applyDecisions(tx:PoolClient,target:string) {
  // Only an unfrozen draft can be sent back to preparation automatically.
  await tx.query(`UPDATE public.ordres_fabrication o SET
       technical_preparation=COALESCE(o.technical_preparation,'{}'::jsonb)||jsonb_build_object('selected_version_id',r.target_id::text,'version_selection_mode','MANUAL'),
       technical_readiness='INCOMPLETE',technical_submitted_at=NULL,technical_submitted_by=NULL,
       updated_at=now(),updated_by=r.reviewed_by
    FROM public.plan_reviews r WHERE r.target_id=$1 AND r.decisions->'jobs'->>o.id::text='restart'
      AND o.statut='BROUILLON' AND o.technical_snapshot_sha256 IS NULL AND o.technical_readiness IS DISTINCT FROM 'VALIDATED'
      AND o.piece_technique_version_id IS NULL AND (o.technical_preparation->>'selected_version_id') IS DISTINCT FROM r.target_id::text`,[target])
  // Never rewrite completed quantities or a frozen manufacturing dossier.
  await tx.query(`UPDATE public.commande_ligne cl SET piece_technique_version_id=(o->>'original_version_id')::uuid,updated_at=now()
    FROM public.plan_reviews r CROSS JOIN LATERAL jsonb_array_elements(r.decisions->'snapshot'->'orders') o
    WHERE r.target_id=$1 AND cl.id=(o->>'line_id')::bigint AND r.decisions->'lines'->>cl.id::text='keep'
      AND o->>'original_version_id' IS NOT NULL AND cl.piece_technique_version_id=r.target_id`,[target])
  await tx.query(`UPDATE public.commande_ligne cl SET piece_technique_version_id=r.target_id, updated_at=now()
    FROM public.plan_reviews r WHERE r.target_id=$1 AND r.decisions->'lines'->>cl.id::text='switch'
    AND cl.piece_technique_version_id IS DISTINCT FROM r.target_id`,[target])
}

export async function checkPlanReview(tx:PoolClient,v:PieceTechniqueVersionRow) {
  const clean=await tx.query(`SELECT 1 FROM public.ged_document_links l
    JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL AND d.class_key='PLAN_CLIENT'
    JOIN public.ged_document_versions g ON g.id=d.current_version_id AND g.status='APPLICABLE'
    JOIN public.ged_upload_sessions u ON u.id=g.upload_session_id AND u.scan_status='clean' AND u.quarantine_status='released'
    WHERE l.entity_type='PIECE_TECHNIQUE_VERSION' AND l.entity_id=$1 AND l.link_role IN ('PLAN_CLIENT','PLAN','TECHNICAL_DRAWING')`,[v.id])
  if(!clean.rowCount) conflict("Importez et validez le plan client de cette version avant publication.")
  const state=await planBalance(tx,v.piece_technique_id,v.id)
  if (state.definition.source_status === "BROUILLON") {
    // First publication after a client index change during preparation. A superseded
    // draft, another open validation or an existing release requires a fresh review.
    const candidates = await tx.query<{ id: string; statut: string }>(
      `SELECT id, statut FROM public.piece_technique_versions
       WHERE piece_technique_id=$1 AND statut IN ('APPLICABLE','EN_VALIDATION','BROUILLON')
       ORDER BY (statut <> 'BROUILLON') DESC, created_at DESC, id DESC LIMIT 2`, [v.piece_technique_id])
    const [target, source] = candidates.rows
    if (!v.impact_interchangeabilite || target?.id !== v.id || source?.id !== state.definition.source_id ||
        source?.statut !== "BROUILLON") conflict("La pièce a changé. Vérifiez le dernier indice avant publication.")
  } else if(state.definition.source_status!=="APPLICABLE"){
    const latest=await tx.query("SELECT id FROM public.piece_technique_versions WHERE piece_technique_id=$1 AND statut IN ('APPLICABLE','OBSOLETE') ORDER BY (statut='APPLICABLE') DESC,created_at DESC,id DESC LIMIT 1",[v.piece_technique_id])
    if(state.definition.source_status!=="OBSOLETE" || latest.rows[0]?.id!==state.definition.source_id) conflict("Repartez du plan applicable.")
  }
  if(!state.definition.impact)return
  const {lots,orders,jobs}=state
  if(!state.definition.decisions || JSON.stringify(state.definition.decisions.snapshot)!==JSON.stringify((await tx.query("SELECT $1::jsonb AS value",[{lots,orders,jobs}])).rows[0].value))
    conflict("Confirmez le bilan actualisé des commandes, du stock et des OF avant publication.")
}

export async function publishPlanCodes(tx:PoolClient,v:PieceTechniqueVersionRow){
  const piece=v.piece_technique_id
  if(!v.code_metier) conflict("Code du plan manquant.")
  const row=(await tx.query(`SELECT p.code_piece,p.article_id,a.code FROM public.pieces_techniques p
    LEFT JOIN public.articles a ON a.id=p.article_id WHERE p.id=$1 FOR UPDATE OF p`,[piece])).rows[0]
  for(const [kind,id,oldCode,newCode] of [["piece",piece,row.code_piece,v.code_metier],["article",row.article_id,row.code,"ART-FAB-"+v.code_metier]]){
    if(!id)continue
    for(const code of [oldCode,newCode]){
      await tx.query("INSERT INTO public.plan_code_history(kind,code,owner_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[kind,code,id])
      if(!(await tx.query("SELECT 1 FROM public.plan_code_history WHERE kind=$1 AND code=$2 AND owner_id=$3",[kind,code,id])).rowCount)
        conflict("Référence déjà utilisée par une autre fiche.")
    }
  }
  await tx.query("UPDATE public.pieces_techniques SET code_piece=$2 WHERE id=$1",[piece,v.code_metier])
  if(row.article_id)await tx.query("UPDATE public.articles SET code=$2,updated_at=now() WHERE id=$1",[row.article_id,"ART-FAB-"+v.code_metier])
  await applyDecisions(tx,v.id)
}
