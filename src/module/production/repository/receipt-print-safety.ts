// A later receipt can replace the missing balance without replacing the original
// bags. Never infer that all labels remain valid from a lot total alone. A
// movement between internal stock locations leaves the bags intact. Match
// both posted legs to their canonical transfer, never only its reason or size.
// doc_id is uuid on historical installations and text on fresh ones. It also
// stores non-UUID document numbers in text databases. Compare both as text.
export function receiptStillIntactSql(movement: "movement" | "m", lot: "lot" | "l" = "lot") {
  return `(${movement}.qty>0 AND ${movement}.posted_at IS NOT NULL
    AND ${movement}.qty <= (SELECT SUM(b.qty_total) FROM public.stock_batches b WHERE b.lot_id=${lot}.id)
    AND NOT EXISTS (
      SELECT 1 FROM public.stock_movement_lines issued
      JOIN public.stock_movements departure ON departure.id=issued.movement_id
      WHERE issued.lot_id=${lot}.id AND departure.id<>${movement}.id AND departure.status='POSTED'
        AND departure.movement_type NOT IN ('IN','TRANSFER')
        AND (departure.posted_at IS NULL OR departure.posted_at>=${movement}.posted_at)
        AND NOT EXISTS (
          SELECT 1
          FROM public.stock_movements transfer
          JOIN public.stock_movement_lines route ON route.movement_id=transfer.id AND route.line_no=issued.line_no
          JOIN public.stock_movements arrival ON arrival.correlation_id=transfer.correlation_id
            AND arrival.doc_type='STOCK_TRANSFER_INTERNAL' AND arrival.doc_id::text=transfer.id::text
            AND arrival.movement_type='IN' AND arrival.status='POSTED'
          JOIN public.stock_movement_lines received ON received.movement_id=arrival.id AND received.line_no=route.line_no
          WHERE departure.movement_type='OUT' AND departure.doc_type='STOCK_TRANSFER_INTERNAL'
            AND transfer.correlation_id=departure.correlation_id AND transfer.id::text=departure.doc_id::text
            AND transfer.movement_type='TRANSFER' AND transfer.status='POSTED'
            AND transfer.qty=departure.qty AND arrival.qty=departure.qty
            AND arrival.article_id=departure.article_id AND transfer.article_id=departure.article_id
            AND route.lot_id=issued.lot_id AND received.lot_id=issued.lot_id
            AND route.article_id=issued.article_id AND received.article_id=issued.article_id
            AND route.qty=issued.qty AND received.qty=issued.qty
            AND route.unite IS NOT DISTINCT FROM issued.unite AND received.unite IS NOT DISTINCT FROM issued.unite
            AND route.src_emplacement_id=issued.src_emplacement_id AND route.dst_emplacement_id=received.dst_emplacement_id
            AND route.src_magasin_id=issued.src_magasin_id AND route.dst_magasin_id=received.dst_magasin_id
            AND NOT EXISTS (SELECT 1 FROM public.stock_movements correction
              WHERE correction.reversal_of_id IN (arrival.id,transfer.id) AND correction.status='POSTED')
        )
        AND NOT EXISTS (SELECT 1 FROM public.stock_movements undo
                         WHERE undo.reversal_of_id=departure.id AND undo.status='POSTED')
    ))`
}

// An isolated supplier return has its own identity, even after its disposition.
// Do not let a direct OF receipt add unrelated pieces to that same lot.
export function mayReceiveProductionSql(lot: "lots" | "l") {
  return `NOT EXISTS (
    SELECT 1 FROM public.stock_movement_lines isolated
    JOIN public.stock_movements original ON original.id=isolated.movement_id
    WHERE isolated.lot_id=${lot}.id AND original.source_document_type='RECEPTION_FOURNISSEUR'
      AND original.reason_code='SUBCONTRACT_QUARANTINE' AND original.movement_type='IN'
      AND original.status='POSTED'
  )`
}
