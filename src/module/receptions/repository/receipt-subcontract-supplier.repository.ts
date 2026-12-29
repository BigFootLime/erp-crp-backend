import { treatmentBags } from "./receipt-treatment-packaging.repository";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { readSubcontractPredecessorsTx } from "../../commande-fournisseur/repository/subcontract-purchase.repository";
import { provisionalServiceQuantity } from "../../planning/domain/procurement-forecast";
import { consumableCommand } from "../../production/repository/consumable-command.repository";
import { enqueueProductionOfChanged, productionRealtimeActionFromAudit } from "../../production/repository/production-realtime.repository";
import { resolveReceiptCheckPlan, type QualityActor } from "../../qualite/repository/quality-360.repository";
import { readSubcontractSuccessors } from "../../subcontract/subcontract-flow.service";
import { parseSubcontractServiceProof } from "../../subcontract/subcontract-purchase-evidence.repository";
import { assertTreatmentReturnPlanEvidence, validateStandalonePlanMeasurements, type ReturnPlanSource } from "../domain/treatment-return-plan";
import type { SupplierSubcontractReturnControlBody } from "../validators/receipt-processing.validators";
import { closeTreatmentReception, routeConformingSubcontractReturn } from "./receipt-subcontract-destination.repository";
import { assertSubcontractReceiptDocuments, receiptSubcontractDocumentLabels, supplierDocuments } from "./receipt-subcontract-documents";
import { releaseVerifiedSubcontractReturn } from "./receipt-subcontract-operator-release.repository";
import { processingEvent } from "./receipt-processing.repository";
import { SUBCONTRACT_WIP_RELEASED } from "./receipt-subcontract-stock-evidence";

type Db = Pick<PoolClient, "query">;
type SupplierReturn = {
  receptionId: string; receiptLineId: string; orderLineId: string; lotId: string; lotCode: string;
  operationId: string; phase: string; ofId: number; ofStatus: string; operationStatus: string; quantity: number;
  targetQuantity: number; version: number; articleId: string; supplierId: string; pieceId: string;
  pieceVersionId: string; familyId: string | null; accepted: boolean; released: boolean; sentAt: string | null; frozen: unknown;
};

async function readSupplierReturn(tx: Db, receptionId: string, receiptLineId: string, lock = false) {
  return (await tx.query<SupplierReturn>(
    `SELECT l.id::text AS "receiptLineId",r.id::text AS "receptionId",cl.id::text AS "orderLineId",
      lot.id::text AS "lotId",lot.lot_code AS "lotCode",op.id::text AS "operationId",op.phase::text AS phase,
      o.id::int AS "ofId",o.statut::text AS "ofStatus",op.status::text AS "operationStatus",l.qty_received::float8 AS quantity,
      o.quantite_lancee::float8 AS "targetQuantity",l.processing_version::int AS version,cl.article_id::text AS "articleId",
      cf.fournisseur_id::text AS "supplierId",o.piece_technique_id::text AS "pieceId",pt.famille_id::text AS "familyId",
      o.piece_technique_version_id::text AS "pieceVersionId",COALESCE(frozen.sent_at,cf.date_envoi::timestamptz)::text AS "sentAt",
      proof.receipt_line_id IS NOT NULL AS accepted,lot.lot_status='LIBERE' AS released,
      frozen.payload->'official_snapshot'->'subcontract_services' AS frozen
    FROM public.reception_fournisseur_lignes l JOIN public.receptions_fournisseurs r ON r.id=l.reception_id
    JOIN public.commande_fournisseur_ligne cl ON cl.id=l.commande_fournisseur_ligne_id AND cl.type='SOUS_TRAITANCE'
    JOIN public.commande_fournisseur cf ON cf.id=cl.commande_id AND cf.fournisseur_id=r.fournisseur_id
    JOIN public.commande_fournisseur_document frozen ON frozen.commande_id=cf.id AND frozen.version=cf.version_document
    JOIN public.subcontract_purchase_origins origin ON origin.line_id=cl.id AND origin.material_origin_id IS NULL
      AND origin.preparation_snapshot->>'materialProvider'='SUPPLIER'
    JOIN public.of_operations op ON op.id=origin.operation_id AND op.of_id=origin.of_id
    JOIN public.ordres_fabrication o ON o.id=op.of_id JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
    JOIN public.lots lot ON lot.id=l.lot_id AND lot.article_id=cl.article_id
    LEFT JOIN public.subcontract_supplier_receipt_proofs proof ON proof.receipt_line_id=l.id
    WHERE l.id=$1::uuid AND r.id=$2::uuid AND r.origin_type='SUPPLIER' AND r.confirmation_state='CONFIRMED'
      AND r.status IN ('OPEN','CLOSED') AND cf.statut IN ('PARTIELLEMENT_RECUE','RECUE','CLOTUREE')
      AND cl.statut_ligne='ACTIVE' AND l.processing_policy='PIECES_CONTROLE_EMBALLAGE'
      AND upper(trim(l.stock_unit))='U' AND l.stock_conversion_coef=1
      AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
      AND (lot.expiry_at IS NULL OR lot.expiry_at>now())
      AND (proof.receipt_line_id IS NOT NULL OR lot.lot_status='QUARANTAINE')` +
    (lock ? " FOR UPDATE OF o,op,r,l" : ""), [receiptLineId,receptionId],
  )).rows[0] ?? null;
}

function readFrozenPlan(scope: SupplierReturn) {
  const match = parseSubcontractServiceProof(scope.frozen).find(proof => proof.lineId === scope.orderLineId &&
    proof.materialProvider === "SUPPLIER" && proof.plan.pieceVersionId === scope.pieceVersionId);
  if (!match) throw new HttpError(409, "SUBCONTRACT_ORDER_EVIDENCE_INVALID",
    "Cette livraison doit être reliée à la commande figée et au plan de l’indice fabriqué par le fournisseur.");
  return match.plan;
}

async function resolveSupplierPlans(tx: Db, scope: SupplierReturn) {
  const plan = await resolveReceiptCheckPlan(tx,{article_id:scope.articleId,fournisseur_id:scope.supplierId,
    operation_code:scope.phase,piece_technique_id:scope.pieceId,piece_version_id:scope.pieceVersionId,
    famille_id:scope.familyId??undefined});
  return plan ? [{id:plan.plan.id,code:plan.plan.code,version:plan.plan.version,characteristics:plan.characteristics}] : [];
}

function planSource(scope: SupplierReturn, points: NonNullable<SupplierSubcontractReturnControlBody["planMeasurements"]>): ReturnPlanSource {
  return {
    issueId:scope.receiptLineId,quantity:scope.quantity,proofs:[],
    recorded:{verdict:"CONFORME",appearance:"OK",nonConformityId:null,planMeasurements:points},
  };
}

export async function readSupplierSubcontractControl(receptionId:string,lineId:string,mayReceive:boolean) {
  const scope = await readSupplierReturn(pool,receptionId,lineId);
  if (!scope) return null;
  let validationBlock: { code:string; message:string; details?:unknown } | undefined;
  if (!scope.accepted) {
    try {
      readFrozenPlan(scope);
      await assertSubcontractReceiptDocuments(pool,receptionId,lineId,true);
      for (const plan of await resolveSupplierPlans(pool,scope)) assertTreatmentReturnPlanEvidence(plan,[planSource(scope,[])]);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      validationBlock = {code:error.code,message:error.message,details:error.details};
    }
  }
  return {
    bags:mayReceive && !scope.accepted ? await treatmentBags(pool,scope.ofId,scope.operationId) : undefined,
    version:scope.version,canRecord:mayReceive&&!scope.accepted,reopenRequired:false,formalQualityRequired:false,sources:[],
    supplierMaterial:{quantity:scope.quantity,lotCode:scope.lotCode,accepted:scope.accepted,
      requiredDocuments:supplierDocuments.map(kind=>({kind,label:receiptSubcontractDocumentLabels[kind]})),
      successors:await readSubcontractSuccessors(pool,scope.operationId)},
    ...(validationBlock ? {validationBlock} : {}),
  };
}

async function assertSupplierReturnOperational(tx:Db, scope:SupplierReturn) {
  if (["CANCELLED","BLOCKED","DONE"].includes(scope.operationStatus) ||
    !["PLANIFIE","EN_COURS","EN_PAUSE"].includes(scope.ofStatus)) {
    throw new HttpError(409,"SUBCONTRACT_SUPPLIER_OPERATION_NOT_ACTIVE",
      "Validez la préparation et le planning de l’OF avant de réceptionner cette prestation.");
  }
  if ((await tx.query(`SELECT 1 FROM public.subcontract_work_packages WHERE of_operation_id=$1::uuid
    UNION ALL SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=$1::uuid
    UNION ALL SELECT 1 FROM public.subcontract_operation_completions WHERE operation_id=$1::uuid LIMIT 1`,[scope.operationId])).rowCount) {
    throw new HttpError(409,"SUBCONTRACT_SUPPLIER_FLOW_CONFLICT",
      "Une autre provenance est déjà engagée sur l’opération. Rapprochez les quantités avant de valider la livraison.");
  }
  if ((await tx.query(`SELECT 1 FROM public.quality_control q WHERE (q.lot_id=$2::uuid OR q.reception_ligne_id=$1::uuid)
    AND q.status::text<>'CANCELLED'
    UNION ALL SELECT 1 FROM public.non_conformity nc WHERE (nc.lot_id=$2::uuid OR nc.reception_ligne_id=$1::uuid)
      AND nc.status::text NOT IN('CANCELLED','CLOSED') LIMIT 1`,[scope.receiptLineId,scope.lotId])).rowCount) {
    throw new HttpError(409,"SUBCONTRACT_SUPPLIER_QUALITY_ALREADY_STARTED",
      "Ce lot possède déjà un contrôle ou une non-conformité. Faites rapprocher les preuves avant de le libérer.");
  }
  const predecessors = await readSubcontractPredecessorsTx(tx,scope.operationId);
  const ceiling = provisionalServiceQuantity(scope.targetQuantity,predecessors);
  if (predecessors.length && !ceiling.final) throw new HttpError(409,"SUBCONTRACT_PREVIOUS_OPERATION_OPEN",
    "Clôturez les opérations précédentes avant de valider la réception fournisseur.");
  return ceiling.quantity;
}

export async function recordSupplierSubcontractControl(receptionId:string,lineId:string,body:SupplierSubcontractReturnControlBody,actor:QualityActor) {
  const command = {...body,receptionId,lineId};
  return consumableCommand({},"RECEIPT_SUBCONTRACT_SUPPLIER_CONTROL",command,actor,async tx => {
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    const scope = await readSupplierReturn(tx,receptionId,lineId,true);
    if (!scope) throw new HttpError(409,"SUBCONTRACT_SUPPLIER_RECEIPT_REQUIRED",
      "Reliez le lot reçu à une commande fournisseur confirmée et à sa phase de sous-traitance.");
    if (scope.accepted || scope.version!==body.expectedVersion) throw new HttpError(409,"RECEIPT_PROCESSING_CHANGED",
      "Ce lot a été modifié ou déjà validé. Relisez la réception.");
    if (body.quantity!==scope.quantity || !Number.isInteger(scope.quantity)) throw new HttpError(422,"SUBCONTRACT_SUPPLIER_QUANTITY_INVALID",
      "La quantité contrôlée doit correspondre au nombre entier de pièces du lot reçu.");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["quality-lot:"+scope.lotId]);
    const lot = await tx.query("SELECT id FROM public.lots WHERE id=$1::uuid AND lot_status='QUARANTAINE' AND (expiry_at IS NULL OR expiry_at>now()) FOR UPDATE",
      [scope.lotId]);
    if (!lot.rowCount) throw new HttpError(409,"SUBCONTRACT_SUPPLIER_LOT_CHANGED",
      "Le statut du lot a changé. Relisez le retour fournisseur avant de le libérer.");
    const ceiling = await assertSupplierReturnOperational(tx,scope);
    const previous = (await tx.query<{qty:number}>(`SELECT COALESCE(sum(quantity),0)::float8 AS qty
       FROM public.subcontract_supplier_receipt_proofs WHERE operation_id=$1::uuid`,[scope.operationId])).rows[0].qty;
    if (previous+scope.quantity>ceiling) throw new HttpError(409,"SUBCONTRACT_QUANTITY_EXCEEDED",
      "La réception dépasse les pièces attendues sur cette opération.");
    const plan = readFrozenPlan(scope);
    const documents = await assertSubcontractReceiptDocuments(tx,receptionId,lineId,true);
    const plans = await resolveSupplierPlans(tx,scope);
    const source = planSource(scope,body.planMeasurements??[]);
    const measurements = validateStandalonePlanMeasurements(plans,source,body.planMeasurements??[]);
    for (const receiptPlan of plans) assertTreatmentReturnPlanEvidence(receiptPlan,[source]);
    const successors = await readSubcontractSuccessors(tx,scope.operationId);
    const successor = body.successorId ? successors.find(row=>row.id===body.successorId) : successors.length===1 ? successors[0] : undefined;
    if ((successors.length>0 || body.successorId) && !successor) throw new HttpError(422,"SUBCONTRACT_SUCCEEDING_OPERATION_REQUIRED",
      "Choisissez l’opération suivante active qui utilisera les pièces reçues.");
    const released = await releaseVerifiedSubcontractReturn(tx,{
      lineId,idempotencyKey:body.idempotencyKey,sources:[],actor,supplierMaterial:{documents,measurements},
      scope:{lot_id:scope.lotId,ofId:scope.ofId,operationId:scope.operationId,quantity:scope.quantity,unit:"U",
        coefficient:1,plans,documentIds:documents.map(doc=>doc.id),of_piece_id:scope.pieceId,article_id:scope.articleId,supplier_id:scope.supplierId},
    });
    if (!released) throw new Error("SUBCONTRACT_SUPPLIER_RELEASE_NOT_RECORDED");
    await tx.query(`INSERT INTO public.subcontract_supplier_receipt_proofs
     (receipt_line_id,order_line_id,operation_id,lot_id,quality_control_id,quantity,plan,documents,recorded_by)
     VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7::jsonb,$8::jsonb,$9)`,
    [lineId,scope.orderLineId,scope.operationId,scope.lotId,released.controlId,scope.quantity,JSON.stringify(plan),JSON.stringify(documents),actor.user_id]);
    if (scope.ofStatus==="PLANIFIE") await tx.query(`UPDATE public.ordres_fabrication
      SET statut='EN_COURS',date_lancement_reelle=COALESCE(date_lancement_reelle,($2::timestamptz AT TIME ZONE 'Europe/Paris')::date),
        updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1 AND statut='PLANIFIE'`,[scope.ofId,scope.sentAt,actor.user_id]);
    let distribution;
    if (successor) {
      if(body.manual_bags?.length) throw new HttpError(409,"SUBCONTRACT_WIP_NO_PACKAGING","Ce retour poursuit sa gamme sans mise en stock finale.");
      await tx.query(`INSERT INTO public.production_transfer_batches
        (operation_id,successor_operation_id,quantity,released_quantity,supplier_subcontract_receipt_line_id,created_by)
        VALUES($1::uuid,$2::uuid,$3,$3,$4::uuid,$5)`,[scope.operationId,successor.id,scope.quantity,lineId,actor.user_id]);
      distribution = {destination:"NEXT_OPERATION" as const,successorId:successor.id};
      await processingEvent(tx,lineId,actor,SUBCONTRACT_WIP_RELEASED,{...distribution,materialProvider:"SUPPLIER",
        operationId:scope.operationId,sourceLotId:scope.lotId,quantity:scope.quantity});
    } else {
      distribution = await routeConformingSubcontractReturn(tx,{lineId,receptionId,lotId:scope.lotId,ofId:scope.ofId,
        operationId:scope.operationId,quantity:scope.quantity,unit:"U",actor,sources:[],idempotencyKey:body.idempotencyKey,manualBags:body.manual_bags,supplierMaterial:true});
      if (distribution.destination!=="FINISHED_STOCK") throw new HttpError(409,"SUBCONTRACT_SUCCEEDING_OPERATION_REQUIRED",
        "Le lot doit être affecté à la phase suivante de la gamme.");
    }
    const completed = previous+scope.quantity===ceiling;
    if (completed) await completeSupplierOperation(tx,scope,ceiling,actor,distribution.destination==="FINISHED_STOCK");
    await closeTreatmentReception(tx,receptionId,actor);
    return {accepted:true,materialProvider:"SUPPLIER" as const,quantity:scope.quantity,completed,...distribution};
  });
}

async function completeSupplierOperation(tx:PoolClient,scope:SupplierReturn,quantity:number,actor:QualityActor,finished:boolean) {
  const receiptLines = (await tx.query<{ id:string }>(`SELECT receipt_line_id::text AS id FROM public.subcontract_supplier_receipt_proofs
    WHERE operation_id=$1::uuid ORDER BY recorded_at,receipt_line_id`,[scope.operationId])).rows.map(row=>row.id);
  const proof = {materialProvider:"SUPPLIER",supplierReceiptLines:receiptLines};
  const { rows:[time] } = await tx.query<{started_at:string;ended_at:string}>(`INSERT INTO public.subcontract_operation_completions
    (operation_id,qty_good,unit,started_at,ended_at,recorded_by,evidence)
    VALUES($1::uuid,$2,'U',LEAST(COALESCE($3::timestamptz,now()),now()),now(),$4,$5::jsonb)
    RETURNING started_at::text,ended_at::text`,[scope.operationId,quantity,scope.sentAt,actor.user_id,JSON.stringify(proof)]);
  await tx.query(`UPDATE public.of_operations SET status='DONE',started_at=COALESCE(started_at,$2::timestamptz),
    ended_at=$3::timestamptz,updated_at=clock_timestamp() WHERE id=$1::uuid`,[scope.operationId,time.started_at,time.ended_at]);
  if (finished) await tx.query(`UPDATE public.ordres_fabrication o SET statut='TERMINE',
      date_fin_reelle=COALESCE(date_fin_reelle,($2::timestamptz AT TIME ZONE 'Europe/Paris')::date),updated_at=clock_timestamp(),updated_by=$3
    WHERE o.id=$1 AND o.statut IN('EN_COURS','EN_PAUSE') AND o.quantite_bonne=$4
      AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=o.id AND op.status::text NOT IN('DONE','CANCELLED')
        AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')))`,
  [scope.ofId,time.ended_at,actor.user_id,quantity]);
  const event = await repoInsertAuditLog({tx,...actor,body:{event_type:"ACTION",action:"SUBCONTRACT_SUPPLIER_OPERATION_COMPLETED",
    entity_type:"OF_OPERATION",entity_id:scope.operationId,details:{...proof,quantity}}});
  if (event) await enqueueProductionOfChanged(tx,{ofId:String(scope.ofId),auditId:event.id,
    action:productionRealtimeActionFromAudit("production.of.update"),occurredAt:event.created_at});
}
