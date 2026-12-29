import type { PoolClient } from "pg";
import type { SupplierMaterialOrder } from "../types/planning-central.types";

export async function readSupplierMaterialOrdersTx(tx: Pick<PoolClient,"query">, operationIds: string[]) {
  return (await tx.query<Omit<SupplierMaterialOrder,"returned"|"released"|"lastReturnAt">>(`
    SELECT origin.operation_id::text AS "operationId", line.id::text AS "orderLineId",
      purchase.id::text AS "orderId", purchase.code AS "orderCode",
      purchase.fournisseur_id::text AS "supplierId", COALESCE(supplier.nom,supplier.raison_sociale) AS "supplierName",
      GREATEST(0,line.quantite-COALESCE(line.qty_annulee,0))::float8 AS planned,
      purchase.date_envoi::text AS "sentAt",
      COALESCE(line.date_promesse,purchase.date_promesse)::text AS "promisedDate", line.delai_jours AS "leadDays",
      CASE WHEN origin.preparation_snapshot->>'leadBasis'='CALENDAR' THEN 'CALENDAR' ELSE 'WORKING' END AS "leadBasis"
    FROM public.subcontract_purchase_origins origin
    JOIN public.commande_fournisseur_ligne line ON line.id=origin.line_id
    JOIN public.commande_fournisseur purchase ON purchase.id=line.commande_id
    JOIN public.fournisseurs supplier ON supplier.id=purchase.fournisseur_id
    WHERE origin.operation_id=ANY($1::uuid[]) AND origin.preparation_snapshot->>'materialProvider'='SUPPLIER'
      AND line.statut_ligne='ACTIVE' AND purchase.statut<>'ANNULEE' AND purchase.date_envoi IS NOT NULL
      AND line.quantite>COALESCE(line.qty_annulee,0)
    ORDER BY origin.operation_id,line.position,line.id
  `,[operationIds])).rows;
}

/** A confirmed PO is a planning promise only. Deduct work already represented by a dossier. */
export async function readAcknowledgedServicesTx(tx: Pick<PoolClient,"query">, operationIds: string[]) {
  return (await tx.query<Omit<SupplierMaterialOrder,"returned"|"released"|"lastReturnAt">>(`
    SELECT origin.operation_id::text AS "operationId", line.id::text AS "orderLineId",
      purchase.id::text AS "orderId", purchase.code AS "orderCode",
      purchase.fournisseur_id::text AS "supplierId", COALESCE(supplier.nom,supplier.raison_sociale) AS "supplierName",
      (line.quantite-COALESCE(line.qty_annulee,0)-COALESCE(work.qty_planned,0))::float8 AS planned,
      purchase.date_envoi::text AS "sentAt",
      COALESCE(line.date_promesse,purchase.date_promesse)::text AS "promisedDate", line.delai_jours AS "leadDays",
      CASE WHEN origin.preparation_snapshot->>'leadBasis'='CALENDAR' THEN 'CALENDAR' ELSE 'WORKING' END AS "leadBasis"
    FROM public.subcontract_purchase_origins origin
    JOIN public.commande_fournisseur_ligne line ON line.id=origin.line_id AND line.of_id=origin.of_id
    JOIN public.commande_fournisseur purchase ON purchase.id=line.commande_id
    JOIN public.fournisseurs supplier ON supplier.id=purchase.fournisseur_id
    LEFT JOIN public.subcontract_work_packages work ON work.supplier_order_line_id=line.id AND work.status<>'CANCELLED'
    WHERE origin.operation_id=ANY($1::uuid[]) AND origin.preparation_snapshot->>'materialProvider' IS DISTINCT FROM 'SUPPLIER'
      AND line.type='SOUS_TRAITANCE' AND line.statut_ligne='ACTIVE'
      AND purchase.statut IN ('ACCUSE_RECU','PARTIELLEMENT_RECUE','RECUE','CLOTUREE')
      AND purchase.date_accuse IS NOT NULL AND purchase.date_envoi IS NOT NULL
      AND COALESCE(line.date_promesse,purchase.date_promesse) IS NOT NULL
      AND line.quantite>COALESCE(line.qty_annulee,0)+COALESCE(work.qty_planned,0)
    ORDER BY origin.operation_id,line.position,line.id
  `,[operationIds])).rows;
}
