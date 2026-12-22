import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { closeSettledSupplierOrderTx } from "../../commande-fournisseur/repository/commande-fournisseur.repository";
import { roleHasStrictCommandeFournisseurCapability } from "../../commande-fournisseur/domain/commande-fournisseur-rbac";
import { syncClosedSubcontractOperationTx } from "../../subcontract/subcontract-operation-completion.repository";
import { appendSubcontractAudit } from "../../subcontract/subcontract-audit.repository";
import type { QualityActor } from "../../qualite/repository/quality-360.repository";
import type { SubcontractReturnControlBody } from "../validators/receipt-processing.validators";
import { assertReceiptProcessingClosed } from "./receipt-processing-guard";

type Settlement = NonNullable<SubcontractReturnControlBody["settlement"]>;

export function assertSettlementRequest(input: Settlement, actor: QualityActor, count: number, held: number) {
  if (!roleHasStrictCommandeFournisseurCapability(actor.role,"close"))
    throw new HttpError(403,"SUBCONTRACT_SETTLE_FORBIDDEN","La clôture du bon exige le droit de solder une commande fournisseur.");
  if (count !== 1 || (input.kind === "DAMAGED" ? held !== input.quantity : held !== 0))
    throw new HttpError(409,"SUBCONTRACT_SETTLEMENT_MISMATCH","Vérifiez les origines et le nombre de pièces abîmées ou manquantes avant de solder.");
}

/** Called only after Quality and routing. A failure rolls back the full decision. */
export async function settleSubcontractTx(tx:PoolClient, originId:string, lineId:string, input:Settlement, actor:QualityActor) {
  const damaged=input.kind==="DAMAGED";
  const reason=(damaged ? "Pièces abîmées isolées" : "Pièces perdues chez le prestataire")+" ("+input.quantity+") · "+input.reason;
  const {rows:[row]}=await tx.query(`SELECT p.id,p.status,p.of_operation_id AS op,l.id AS line,l.commande_id AS purchase,
      q.issued,q.received,p.qty_planned::float8 AS planned,
      (CASE WHEN p.billing_mode='FLAT_FEE' THEN p.qty_planned ELSE l.quantite END-l.qty_annulee)::float8 AS expected
    FROM public.reception_subcontract_origins o JOIN public.subcontract_work_packages p ON p.id=o.package_id
    JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id
    JOIN public.commande_fournisseur c ON c.id=l.commande_id
    CROSS JOIN LATERAL (SELECT sum(qty) FILTER(WHERE event_type='ISSUE')::float8 AS issued,
        sum(qty) FILTER(WHERE event_type='RETURN')::float8 AS received
      FROM public.subcontract_work_package_ledger WHERE package_id=p.id) q
    WHERE o.id=$1 AND o.receipt_line_id=$2 AND l.statut_ligne='ACTIVE'
      AND NOT EXISTS(SELECT 1 FROM public.subcontract_work_packages other
        WHERE other.supplier_order_line_id=l.id AND other.id<>p.id AND other.status<>'CANCELLED')
    FOR UPDATE OF p,l,c`,[originId,lineId]);
  if(!row || row.issued!==row.planned || row.issued!==row.expected || row.received<=0 ||
     row.issued-row.received!==(damaged ? 0 : input.quantity) || !(damaged ? ["SENT","CLOSED"].includes(row.status) : row.status==="SENT"))
    throw new HttpError(409,"SUBCONTRACT_OUTSTANDING_CHANGED","Les quantités confiées ou revenues ne permettent pas ce solde. Gardez une réception partielle.");
  await assertReceiptProcessingClosed(tx,{orderLineId:row.line,closeTreatment:true});
  if (!damaged) {
    await tx.query("INSERT INTO public.subcontract_shortfalls(package_id,origin_id,qty,reason,actor_id) VALUES($1,$2,$3,$4,$5)",
      [row.id,originId,input.quantity,input.reason,actor.user_id]);
  }
  if (row.status==="SENT") {
    await tx.query("UPDATE public.subcontract_work_packages SET status='CLOSED',row_version=row_version+1,closed_at=now(),closed_by=$2,close_reason=$3 WHERE id=$1",
      [row.id,actor.user_id,reason]);
  }
  await appendSubcontractAudit(tx,actor.user_id,"SETTLED",row.id,{originId,...input});
  const otherOpen=(await tx.query("SELECT 1 FROM public.subcontract_work_packages WHERE of_operation_id=$1 AND status IN ('OPEN','SENT') LIMIT 1",[row.op])).rowCount;
  if (!otherOpen && !await syncClosedSubcontractOperationTx(tx,row.op,actor.user_id,damaged))
    throw new HttpError(409,"SUBCONTRACT_SETTLEMENT_PENDING","Le solde de la phase exige toutes les preuves de transfert et de traitement des écarts. Réceptionnez sans solder.");
  await closeSettledSupplierOrderTx(tx,row.purchase,row.line,reason,actor);
  return {orderClosed:true,phaseClosed:!otherOpen,kind:input.kind,quantity:input.quantity};
}

/** A supplier NC must first have an actual posted scrap/return. The person
 * settling the order authorized it during inspection, independently of the
 * person recording the final disposition. Always recheck that authority. */
export async function pendingSettlementTx(tx:PoolClient, ncId:string) {
  const request = (await tx.query<{origin:string;line:string;author:number;role:string;decision:Settlement}>(`
    SELECT o.id AS origin,e.receipt_line_id AS line,e.actor_id AS author,u.role,e.details->'settlement' AS decision
    FROM public.non_conformity nc JOIN public.reception_processing_events e ON e.receipt_line_id=nc.reception_ligne_id
    JOIN public.users u ON u.id=e.actor_id
    JOIN public.reception_subcontract_origins o ON o.receipt_line_id=e.receipt_line_id AND e.details->>'originId'=o.id::text
    JOIN public.subcontract_work_packages p ON p.id=o.package_id AND p.status='SENT'
    WHERE nc.id=$1 AND nc.status::text NOT IN ('CANCELLED','CLOSED') AND e.event_type='SUBCONTRACT_SETTLEMENT_REQUESTED'
      AND e.details->>'nonConformityId'=nc.id::text AND e.details->'settlement'->>'kind'='DAMAGED'
      AND e.details->'settlement'->'quantity'=to_jsonb(nc.qty)
    LIMIT 1`,[ncId])).rows[0];
  if (!request || !roleHasStrictCommandeFournisseurCapability(request.role,"close")) return null;
  await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
  return request;
}

export async function applyPendingSettlementTx(tx:PoolClient,ncId:string,request:NonNullable<Awaited<ReturnType<typeof pendingSettlementTx>>>,audit:QualityActor) {
  const {rows:[row]}=await tx.query(`SELECT sum(d.qty)::float8 AS removed FROM public.non_conformity_dispositions d
    JOIN public.stock_movements m ON m.id=d.stock_movement_id AND m.status='POSTED'
    WHERE d.non_conformity_id=$1 AND d.disposition_type IN ('RETURN_SUPPLIER','SCRAP')`,[ncId]);
  if (row.removed !== request.decision.quantity) return;
  await tx.query("SAVEPOINT supplier_settlement");
  try {
    await settleSubcontractTx(tx,request.origin,request.line,request.decision,{...audit,user_id:request.author,role:request.role});
    await tx.query("RELEASE SAVEPOINT supplier_settlement");
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT supplier_settlement");
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    await appendSubcontractAudit(tx,audit.user_id,"SETTLEMENT_PENDING",request.origin,{ncId,reason:error.message});
  }
}
