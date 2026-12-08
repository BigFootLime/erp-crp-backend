export const conformingProductionReceiptReleaseSql = `
  SELECT r.of_id, r.lot_id, r.created_at, receipt_lot.article_id,
         qc.id AS control_id, rd.id AS decision_id, rd.decided_at,
         qc.unite, qc.qty_released, qc.qty_held, qc.qty_consumed
  FROM public.of_receipts r
  JOIN public.lots receipt_lot ON receipt_lot.id = r.lot_id
  JOIN public.stock_levels receipt_level ON receipt_level.id = r.stock_level_id AND receipt_level.article_id = receipt_lot.article_id
  JOIN public.units receipt_unit ON receipt_unit.id = receipt_level.unit_id
  JOIN public.quality_control qc
    ON qc.lot_id = r.lot_id AND qc.of_id = r.of_id AND qc.article_id = receipt_lot.article_id
   AND qc.source_type = 'LOT' AND qc.source_id = r.lot_id::text AND qc.trigger_type = 'RECEPTION'
  JOIN public.quality_release_decision rd
    ON rd.quality_control_id = qc.id AND rd.object_type = 'LOT' AND rd.object_id = r.lot_id::text
   AND rd.idempotency_key = r.idempotency_key AND rd.preview_sha256 = r.request_hash
  WHERE COALESCE(receipt_lot.origin_stock_scope, receipt_lot.source_scope, receipt_lot.stock_scope, 'NEW') = 'NEW'
    AND r.request_payload @> '{"lot_mode":"NEW","receipt_inspection":"CONFORME"}'::jsonb
    AND r.quality_status = 'LIBERE' AND r.qty_ok > 0 AND r.qty_scrap = 0 AND r.qty_rework = 0
    AND qc.status = 'VALIDATED' AND qc.verdict = 'CONFORME' AND qc.validation_date IS NOT NULL
    AND qc.qty_released = r.qty_ok AND rd.qty = r.qty_ok AND rd.unite = qc.unite
    AND lower(btrim(qc.unite)) = lower(btrim(receipt_unit.code))
    AND rd.decision = 'FULL' AND rd.verdict = 'CONFORME' AND rd.derogation_id IS NULL
`;
