// A later receipt can replace the missing balance without replacing the original
// bags. Never infer that all labels remain valid from a lot total alone. A
// movement between internal stock locations leaves the bags intact.
export function receiptStillIntactSql(movement: "movement" | "m", lot: "lot" | "l" = "lot") {
  return `(${movement}.qty>0 AND ${movement}.posted_at IS NOT NULL
    AND ${movement}.qty <= (SELECT SUM(b.qty_total) FROM public.stock_batches b WHERE b.lot_id=${lot}.id)
    AND NOT EXISTS (
      SELECT 1 FROM public.stock_movement_lines issued
      JOIN public.stock_movements departure ON departure.id=issued.movement_id
      WHERE issued.lot_id=${lot}.id AND departure.id<>${movement}.id AND departure.status='POSTED'
        AND departure.movement_type NOT IN ('IN','TRANSFER')
        AND (departure.posted_at IS NULL OR departure.posted_at>=${movement}.posted_at)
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
