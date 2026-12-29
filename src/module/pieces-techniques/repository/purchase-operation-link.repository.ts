import { compatibleSubcontractVersionsSql } from "../../subcontract/subcontract-version.sql";
import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import { bindIssuedFinishPurchaseTx, syncOperationFinishTitleTx } from '../../surface-finish/repository/surface-finish-purchase-link.repository';
import { assertPreparationMutable, loadPreparationOrder } from '../../production/repository/production-preparation.repository';
import type { PurchasePreparationOf } from '../validators/pieces-techniques.validators';

type Db = Pick<PoolClient, 'query'>;

export async function lockPurchasePreparationOfTx(tx: Db, pieceId: string, preparation: PurchasePreparationOf) {
  const of = await loadPreparationOrder(tx, preparation.id, true);
  if (of.piece_technique_id !== pieceId) {
    throw new HttpError(422, 'PURCHASE_OF_MISMATCH', 'Cet OF ne correspond pas à la pièce de l’achat.');
  }
  assertPreparationMutable(of, preparation.expected_updated_at);
  if (of.technical_snapshot_sha256 || of.technical_readiness === 'VALIDATED') {
    throw new HttpError(409, 'OF_PREPARATION_LOCKED', 'La gamme de cet OF est figée. Passez par une révision de l’OF.');
  }
  const engaged = await tx.query(`SELECT 1 FROM public.planning_events e
    WHERE e.of_id=$1 AND e.archived_at IS NULL AND e.status<>'CANCELLED'
    UNION ALL SELECT 1 FROM public.of_operations o
    WHERE o.of_id=$1 AND (o.status::text IN ('RUNNING','DONE')
      OR EXISTS (SELECT 1 FROM public.planning_events e WHERE e.of_operation_id=o.id AND e.archived_at IS NULL AND e.status<>'CANCELLED')
      OR EXISTS (SELECT 1 FROM public.planning_tasks t WHERE t.operation_id=o.id AND t.committed_end>t.committed_start))
    LIMIT 1`, [of.id]);
  if (engaged.rows.length) {
    throw new HttpError(409, 'OF_PREPARATION_LOCKED', 'Des opérations de cet OF sont déjà engagées. Passez par une révision de l’OF.');
  }
  return of;
}

type LockedPreparationOf = Awaited<ReturnType<typeof lockPurchasePreparationOfTx>>;

async function selectPurchaseGammeForOfTx(
  tx: Db, of: LockedPreparationOf, versionId: string, gammeId: string, sourceGammeId: string | null, actorId: number,
) {
  if (of.version_id !== versionId) {
    throw new HttpError(409, 'PURCHASE_OF_VERSION_CHANGED', 'L’indice de cet OF a changé. Rechargez sa préparation.');
  }
  const selectedGamme = of.technical_preparation?.selected_gamme_id;
  if (selectedGamme === gammeId) return;
  const currentGamme = selectedGamme ?? (await tx.query<{ id: string }>(
    'SELECT id::text FROM public.gammes WHERE piece_technique_version_id=$1::uuid AND is_current', [versionId],
  )).rows[0]?.id ?? null;
  if (gammeId !== currentGamme && sourceGammeId !== currentGamme) {
    throw new HttpError(409, 'PURCHASE_OF_GAMME_CHANGED', 'Choisissez une phase dans la gamme de cet OF ou dans sa copie de travail.');
  }
  await tx.query(`UPDATE public.ordres_fabrication
    SET technical_preparation=COALESCE(technical_preparation,'{}'::jsonb) || jsonb_build_object('selected_gamme_id',$2::text),
        updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1`, [of.id, gammeId, actorId]);
}

/** Atomic add/move/detach command; caller owns the transaction and audit. Purchase prices and quantities are untouched. */
export async function linkPurchaseOperationTx(tx:Db,input:{pieceId:string;lineId:string;operationId?:string|null;phase?:number|null;actorId:number;preparationOf?:LockedPreparationOf}){
 const purchase=(await tx.query<{article_id:string|null;piece_technique_version_id:string|null;type_achat:string;gamme_operation_id:string|null;phase:number|null}>(`SELECT article_id::text,piece_technique_version_id::text,type_achat,gamme_operation_id::text,phase FROM public.pieces_techniques_achats WHERE id=$1::uuid AND piece_technique_id=$2::uuid FOR UPDATE`,[input.lineId,input.pieceId])).rows[0];
 if(!purchase?.article_id||!purchase.piece_technique_version_id||!['MATIERE','TRAITEMENT','SOUS_TRAITANCE'].includes(purchase.type_achat))throw new HttpError(422,'PURCHASE_OPERATION_CONTEXT','Sélectionnez un article et un dossier avant le rattachement.');
 await tx.query('SELECT 1 FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE',[purchase.piece_technique_version_id]);
 const material=purchase.type_achat==='MATIERE';
 const treatment=purchase.type_achat==='TRAITEMENT';
 // Lock both old and requested operations in stable order before changing either association.
 const ids=[purchase.gamme_operation_id,input.operationId].filter((id):id is string=>typeof id==='string');
 if(ids.length)await tx.query(`SELECT o.id FROM public.pieces_techniques_operations o JOIN public.gammes g ON g.id=o.gamme_id WHERE o.id=ANY($1::uuid[]) ORDER BY o.id FOR UPDATE OF o,g`,[ids]);
 if(purchase.gamme_operation_id){
  const old=(await tx.query(`SELECT 1 FROM public.pieces_techniques_operations o JOIN public.gammes g ON g.id=o.gamme_id WHERE o.id=$1::uuid AND g.piece_technique_version_id=$2::uuid AND g.statut IN ('BROUILLON','EN_VALIDATION')`,[purchase.gamme_operation_id,purchase.piece_technique_version_id])).rowCount;
  if(!old)throw new HttpError(409,'GAMME_NOT_EDITABLE','Le rattachement appartient à une gamme figée. Préparez une gamme de travail pour le modifier.');
 }
 const detachOld=async()=>{
  if(purchase.gamme_operation_id&&treatment)await tx.query('DELETE FROM public.gamme_operation_finitions WHERE achat_ligne_id=$1::uuid AND gamme_operation_id=$2::uuid',[input.lineId,purchase.gamme_operation_id]);
 };
 if(input.operationId===null){
  await detachOld();
  await tx.query(`UPDATE public.pieces_techniques_achats SET gamme_operation_id=NULL,gamme_id=NULL,phase=NULL,source='MANUEL',updated_at=now() WHERE id=$1::uuid`,[input.lineId]);
  if(purchase.gamme_operation_id&&treatment)await syncOperationFinishTitleTx(tx,purchase.gamme_operation_id);
  return {mode:'DETACH',operation_id:null,phase:null,previous_operation_id:purchase.gamme_operation_id,type_achat:purchase.type_achat,article_id:purchase.article_id};
 }
 const candidates=await tx.query<{id:string;phase:number;designation:string;gamme_id:string;source_gamme_id:string|null}>(`SELECT o.id::text,o.phase,o.designation,o.gamme_id::text,g.source_gamme_id::text FROM public.pieces_techniques_operations o JOIN public.gammes g ON g.id=o.gamme_id WHERE o.piece_technique_id=$1::uuid AND g.piece_technique_version_id=$2::uuid AND g.statut IN ('BROUILLON','EN_VALIDATION') AND o.type_operation=$3 AND o.phase IS NOT NULL AND ($4::uuid IS NOT NULL AND o.id=$4::uuid OR $4::uuid IS NULL AND o.phase=$5) FOR UPDATE OF o,g`,[input.pieceId,purchase.piece_technique_version_id,material?'DECOUPE':'SOUS_TRAITANCE',input.operationId??null,input.phase??null]);
 if(candidates.rows.length!==1)throw new HttpError(422,'PURCHASE_OPERATION_CHOICE','Choisissez une opération compatible dans la fenêtre de gamme.');
 const operation=candidates.rows[0];
 const article=(await tx.query<{designation_courte:string|null}>(material
  ? `SELECT NULL::text AS designation_courte FROM public.articles WHERE id=$1::uuid AND article_category='matiere' AND is_active`
  : treatment
    ? `SELECT f.designation_courte FROM public.articles a JOIN public.articles_traitement t ON t.article_id=a.id JOIN public.surface_finish_revisions r ON r.id=t.finish_revision_id JOIN public.surface_finishes f ON f.id=r.finish_id WHERE a.id=$1::uuid AND a.is_active AND t.piece_technique_id=$2::uuid AND t.superseded_at IS NULL`
    : `SELECT NULL::text AS designation_courte
       FROM public.articles a
       JOIN public.article_category_link c ON c.article_id=a.id AND c.category_code='sous_traitance'
       JOIN public.article_subcontract_definition d ON d.article_id=a.id AND d.piece_technique_id=$2::uuid
       WHERE a.id=$1::uuid AND a.article_category='achat' AND a.is_active
         AND d.piece_technique_version_id IN (${compatibleSubcontractVersionsSql("$3")})`,
  [purchase.article_id,...(material?[]:[input.pieceId]),...(material||treatment?[]:[purchase.piece_technique_version_id])])).rows[0];
 if(!article)throw new HttpError(422,'PURCHASE_ARTICLE_INCOMPATIBLE','Choisissez un article compatible avec le besoin, la pièce et le plan de ce dossier.');
 if(treatment&&Number((await tx.query(`SELECT count(*) AS count FROM public.pieces_techniques_achats WHERE gamme_operation_id=$1::uuid AND type_achat='TRAITEMENT' AND id<>$2::uuid`,[operation.id,input.lineId])).rows[0].count)>=2)throw new HttpError(422,'OPERATION_FINISH_LIMIT_REACHED','Deux procédés spéciaux au maximum sur une opération.');
 if(input.preparationOf) await selectPurchaseGammeForOfTx(tx,input.preparationOf,purchase.piece_technique_version_id,operation.gamme_id,operation.source_gamme_id,input.actorId);
 const moved=Boolean(purchase.gamme_operation_id&&purchase.gamme_operation_id!==operation.id);
 if(moved)await detachOld();
 await tx.query(`UPDATE public.pieces_techniques_achats SET gamme_operation_id=$2::uuid,phase=$3,gamme_id=$4::uuid WHERE id=$1::uuid AND (gamme_operation_id IS DISTINCT FROM $2::uuid OR phase IS DISTINCT FROM $3 OR gamme_id IS DISTINCT FROM $4::uuid)`,[input.lineId,operation.id,operation.phase,operation.gamme_id]);
 if(treatment){
  await bindIssuedFinishPurchaseTx(tx,{operationId:operation.id,versionId:purchase.piece_technique_version_id,articleId:purchase.article_id,lineId:input.lineId,actorId:input.actorId});
  await syncOperationFinishTitleTx(tx,operation.id);
  if(moved&&purchase.gamme_operation_id)await syncOperationFinishTitleTx(tx,purchase.gamme_operation_id);
 }
 return {mode:moved?'MOVE':'LINK',operation_id:operation.id,previous_operation_id:purchase.gamme_operation_id,phase:operation.phase,type_achat:purchase.type_achat,article_id:purchase.article_id,previous_designation:operation.designation,designation:treatment?article.designation_courte:operation.designation,designation_preserved:!treatment,...(input.preparationOf ? { of_id: input.preparationOf.id, gamme_id: operation.gamme_id } : {})};
}
