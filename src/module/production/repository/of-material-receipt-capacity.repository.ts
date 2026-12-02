import type { PoolClient } from "pg";

type Queryer = Pick<PoolClient, "query">;

type PostedMaterialReceipt = {
  id: string;
  qty: number;
  line_id: string | null;
  article_id: string;
  source_article_id?: string;
  lot_id: string | null;
  unite: string | null;
  movement_status: string;
  dst_magasin_id: string | null;
  dst_emplacement_id: string | null;
  receipt_start: number;
};

type MaterialReceiptAllocation = {
  id: string;
  material_need_id: string | null;
  source_ref: string | null;
  need_type: string;
  line_article_id: string | null;
  line_unit: string | null;
  of_id: number | string | null;
  assigned: number;
  receipt_offset: number | null;
  article_id: string | null;
  unit: string | null;
  operation_id: string | null;
  kept_separate: boolean;
  transferred: number;
};

export async function readMaterialReceipt(tx: Queryer, receiptId: string, portionId?: string) {
  return portionId ? (await tx.query<PostedMaterialReceipt>(`SELECT s.id::text,p.stock_quantity::float8 AS qty,r.commande_fournisseur_ligne_id::text AS line_id,
    r.article_id::text AS source_article_id,r.stock_article_id::text AS article_id,p.stock_lot_id::text AS lot_id,ml.unite,m.status AS movement_status,ml.dst_magasin_id::text,ml.dst_emplacement_id,
    (COALESCE((SELECT sum(previous.qty_received*COALESCE(previous.stock_conversion_coef,1)) FROM public.reception_fournisseur_lignes previous
      WHERE previous.commande_fournisseur_ligne_id=r.commande_fournisseur_ligne_id AND (previous.created_at,previous.id)<(r.created_at,r.id)),0)
      +COALESCE((SELECT sum(ps.qty*COALESCE(r.stock_conversion_coef,1)) FROM public.reception_fournisseur_stock_receipts ps JOIN public.stock_movements pm ON pm.id=ps.stock_movement_id AND pm.status='POSTED'
        WHERE ps.reception_line_id=r.id AND (ps.created_at,ps.id)<(s.created_at,s.id)),0)+p.receipt_stock_offset)::float8 AS receipt_start
    FROM public.reception_fournisseur_stock_receipts s JOIN public.reception_fournisseur_lignes r ON r.id=s.reception_line_id
    JOIN public.reception_stock_portions p ON p.receipt_line_id=r.id AND p.stock_movement_id=s.stock_movement_id
    JOIN public.stock_movements m ON m.id=s.stock_movement_id
    JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=p.stock_lot_id
    WHERE s.id=$1::uuid AND p.id=$2::uuid`,[receiptId,portionId])).rows[0] : (await tx.query<PostedMaterialReceipt>(`SELECT s.id::text,ml.qty::float8,r.commande_fournisseur_ligne_id::text AS line_id,
    r.article_id::text,r.lot_id::text,ml.unite,m.status AS movement_status,ml.dst_magasin_id::text,ml.dst_emplacement_id,
    (COALESCE((SELECT sum(previous.qty_received*COALESCE(previous.stock_conversion_coef,pl.coef_conversion,1)) FROM public.reception_fournisseur_lignes previous
      JOIN public.commande_fournisseur_ligne pl ON pl.id=previous.commande_fournisseur_ligne_id
      WHERE previous.commande_fournisseur_ligne_id=r.commande_fournisseur_ligne_id AND(previous.created_at,previous.id)<(r.created_at,r.id)),0)
      +COALESCE((SELECT sum(pml.qty) FROM public.reception_fournisseur_stock_receipts ps JOIN public.stock_movements pm ON pm.id=ps.stock_movement_id AND pm.status='POSTED'
        JOIN public.stock_movement_lines pml ON pml.movement_id=pm.id WHERE ps.reception_line_id=r.id AND(ps.created_at,ps.id)<(s.created_at,s.id)),0))::float8 AS receipt_start
    FROM public.reception_fournisseur_stock_receipts s JOIN public.reception_fournisseur_lignes r ON r.id=s.reception_line_id
    JOIN public.stock_movements m ON m.id=s.stock_movement_id
    JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.line_no=1 WHERE s.id=$1::uuid`,[receiptId])).rows[0];
}

export async function readMaterialReceiptAllocations(tx: Queryer, lineId: string, lock: boolean) {
  return (await tx.query<MaterialReceiptAllocation>(`SELECT b.id::text,b.material_need_id::text,b.besoin_of_id AS of_id,
    b.besoin_ref::text AS source_ref,b.besoin_type::text AS need_type,l.article_id::text AS line_article_id,COALESCE(l.unite_stock,l.unite) AS line_unit,
    (CASE WHEN b.besoin_type='OF_MATERIAL' THEN b.quantite_couverte ELSE b.quantite_couverte*COALESCE(l.coef_conversion,1) END)::float8 AS assigned,b.stock_receipt_offset::float8 AS receipt_offset,
    n.article_id::text,n.unit,n.operation_id::text,
    EXISTS(SELECT 1 FROM public.of_material_revision_resolutions resolution WHERE resolution.previous_need_id=n.id AND resolution.disposition='KEEP_SEPARATE') AS kept_separate,
    COALESCE((SELECT sum(sr.qty_reserved) FROM public.of_material_receipt_transfers t JOIN public.stock_reservations sr ON sr.id=t.reservation_id WHERE t.purchase_need_id=b.id),0)::float8 AS transferred
    FROM public.commande_fournisseur_ligne_besoin b JOIN public.commande_fournisseur_ligne l ON l.id=b.ligne_id
    LEFT JOIN public.v_of_material_need_destinations destination ON destination.source_need_id=b.material_need_id
    LEFT JOIN public.of_material_needs n ON n.id=destination.target_need_id
    WHERE b.ligne_id=$1::uuid AND NOT b.annule ORDER BY b.created_at,b.id ${lock ? "FOR UPDATE OF b" : ""}`,[lineId])).rows;
}

export async function readMaterialReceiptTransferred(tx: Queryer, receiptId: string, portionId?: string): Promise<number> {
  return (await tx.query<{ qty: number }>(`SELECT COALESCE(sum(r.qty_reserved),0)::float8 AS qty FROM public.of_material_receipt_transfers t
    JOIN public.stock_reservations r ON r.id=t.reservation_id WHERE t.receipt_id=$1::uuid ${portionId ? "AND t.stock_portion_id=$2::uuid" : ""}`,portionId?[receiptId,portionId]:[receiptId])).rows[0].qty;
}
