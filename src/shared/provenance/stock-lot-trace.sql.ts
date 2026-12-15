type TraceKind = 'MP_LOT' | 'TRAITEMENT_LOT';

/** Read recorded origins. Do not turn an arbitrary outsourced operation into a treatment. */
export function stockLotTraceReferenceValuesSql(lotExpression: string, kind: TraceKind): string {
  if (!/^[a-z][a-z0-9_]*\.(?:id|lot_id)$/.test(lotExpression)
    || !['MP_LOT', 'TRAITEMENT_LOT'].includes(kind)) throw new Error('Invalid static lot trace expression');
  const recorded = `SELECT trace_reference.reference_value
    FROM public.stock_lot_trace_references trace_reference
    WHERE trace_reference.lot_id = ${lotExpression} AND trace_reference.reference_type = '${kind}'`;
  return `${recorded}\nUNION ALL\n${productionInputs(lotExpression,kind,false)}`;
}

// Only the production journal establishes an OF-level source. A manually
// recorded reference may be useful for reports but does not identify a lot.
function productionInputs(lotExpression: string, kind: TraceKind, details: boolean) {
  const projection = details
    ? `trace_output.of_id, trace_lot.id AS source_lot_id, trace_lot.lot_code AS source_lot_code,
       '${kind}' AS kind, ${kind === 'MP_LOT' ? 'NULL::int' : 'trace_operation.phase'} AS phase`
    : 'trace_lot.lot_code AS reference_value';
  return kind === 'MP_LOT' ? `
    SELECT ${projection}
    FROM public.of_output_lots trace_output
    JOIN public.production_material_debits trace_debit ON trace_debit.of_id = trace_output.of_id
    JOIN public.production_material_debit_sources trace_source ON trace_source.debit_id = trace_debit.id
    JOIN public.stock_movements trace_movement ON trace_movement.id = trace_source.stock_movement_id
    JOIN public.stock_reservations trace_reservation ON trace_reservation.id = trace_source.reservation_id
    JOIN public.lots trace_lot ON trace_lot.id = trace_reservation.lot_id
    WHERE trace_output.lot_id = ${lotExpression}
      AND trace_debit.compensates_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.production_material_debits trace_correction
                     WHERE trace_correction.compensates_id = trace_debit.id)
      AND trace_movement.status = 'POSTED' AND trace_source.actual_qty > 0
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversed
                      WHERE reversed.reversal_of_id=trace_movement.id AND reversed.status='POSTED')` : `
    SELECT ${projection}
    FROM public.of_output_lots trace_output
    JOIN public.of_operations trace_operation ON trace_operation.of_id = trace_output.of_id
    JOIN public.subcontract_operation_completions trace_completion ON trace_completion.operation_id = trace_operation.id
    CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(trace_completion.evidence->'returns') = 'array' THEN trace_completion.evidence->'returns'
      ELSE '[]'::jsonb END) trace_return(value)
    JOIN public.reception_subcontract_origins trace_origin
      ON trace_origin.id::text = trace_return.value->>'originId'
     AND trace_origin.receipt_line_id::text = trace_return.value->>'receiptLineId'
    JOIN public.subcontract_work_packages trace_package ON trace_package.id = trace_origin.package_id
      AND trace_package.of_operation_id = trace_operation.id
    JOIN public.subcontract_purchase_origins trace_purchase ON trace_purchase.line_id = trace_package.supplier_order_line_id
      AND trace_purchase.operation_id = trace_operation.id
    JOIN public.reception_fournisseur_lignes trace_receipt ON trace_receipt.id = trace_origin.receipt_line_id
    JOIN public.lots trace_lot ON trace_lot.id = trace_receipt.lot_id
      AND trace_lot.id::text = trace_return.value->>'lotId'
    WHERE trace_output.lot_id = ${lotExpression}
      AND trace_purchase.preparation_snapshot->'purchase'->>'type_achat' = 'TRAITEMENT'
      AND trace_origin.quantity > 0
      AND (NOT (trace_return.value ? 'released') OR
        CASE WHEN jsonb_typeof(trace_return.value->'released')='number'
          THEN (trace_return.value->>'released')::numeric>0 ELSE false END)`;
}

/** Documentary evidence at production order scope. It cannot determine how
 * much of an input is in a specific output when several lots share an OF. */
export const LOT_PRODUCTION_SOURCES_SQL = `
  SELECT DISTINCT observed.source_lot_id::text,observed.source_lot_code,observed.kind,
    f.id::int AS of_id, f.numero AS of_number, observed.phase
  FROM public.lots finished
  CROSS JOIN LATERAL (
    ${productionInputs('finished.id','MP_LOT',true)}
    UNION ALL
    ${productionInputs('finished.id','TRAITEMENT_LOT',true)}
  ) observed
  JOIN public.ordres_fabrication f ON f.id=observed.of_id
  WHERE finished.id=$1::uuid AND observed.source_lot_id<>finished.id
    AND EXISTS (
      SELECT 1 FROM public.of_receipts r JOIN public.stock_movements entry ON entry.id=r.stock_movement_id
      WHERE r.of_id=observed.of_id AND r.lot_id=finished.id AND r.qty_ok>0
        AND entry.status='POSTED' AND entry.movement_type='IN'
        AND entry.source_document_type='OF' AND entry.source_document_id=observed.of_id::text
        AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=entry.id AND rev.status='POSTED')
    )
  ORDER BY of_id, kind, phase NULLS FIRST, source_lot_code, source_lot_id
`;
