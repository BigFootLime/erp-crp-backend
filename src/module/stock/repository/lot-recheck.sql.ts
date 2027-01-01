// Only a deliberate lot recheck affects this overlay. Normal admissions,
// inherited receipts and allocation checks keep their existing rules.
export function currentPartialRecheck(lot: "availability.lot_id" | "l.id"): string {
  return `SELECT latest.* FROM (
    SELECT qc.id,qc.lot_id,qc.status,qc.trigger_type,qc.source_type,qc.source_id,
      qc.qty_released,qc.qty_held,qc.qty_consumed,qc.unite
    FROM public.quality_control qc
    WHERE qc.lot_id=${lot} AND qc.delivery_allocation_id IS NULL AND qc.status::text<>'CANCELLED'
    ORDER BY qc.control_date DESC,qc.id DESC LIMIT 1
  ) latest
  WHERE latest.trigger_type='RECHECK' AND latest.source_type='LOT'
    AND latest.source_id=latest.lot_id::text AND latest.status::text='VALIDATED'
    AND latest.qty_released>0 AND latest.qty_held>0`;
}

export const traceLotStatus = `CASE WHEN l.lot_status='LIBERE' AND EXISTS (
  ${currentPartialRecheck("l.id")}
) THEN 'PARTIAL_RELEASE' ELSE l.lot_status::text END`;
