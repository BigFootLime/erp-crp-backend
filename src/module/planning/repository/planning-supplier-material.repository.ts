import type { PoolClient } from "pg";
import type { SupplierMaterialOrder } from "../types/planning-central.types";

export async function readSupplierMaterialOrdersTx(tx: Pick<PoolClient,"query">, operationIds: string[]) {
  return (await tx.query<Omit<SupplierMaterialOrder,"returned"|"released"|"lastReturnAt">>(`
    SELECT origin.operation_id::text AS "operationId", line.id::text AS "orderLineId",
      purchase.id::text AS "orderId", purchase.code AS "orderCode",
      purchase.fournisseur_id::text AS "supplierId", COALESCE(supplier.nom,supplier.raison_sociale) AS "supplierName",
      GREATEST(0,line.quantite-COALESCE(line.qty_annulee,0))::float8 AS planned,
      purchase.date_envoi::text AS "sentAt",
      COALESCE(line.date_promesse,purchase.date_promesse)::text AS "promisedDate", line.delai_jours AS "leadDays"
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
