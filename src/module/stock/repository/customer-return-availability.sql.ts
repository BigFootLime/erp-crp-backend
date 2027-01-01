import { currentPartialRecheck } from "./lot-recheck.sql";

function lotCommitments(lot: "cr.lot_id" | "checked.lot_id") {
  return `
      SELECT r.stock_batch_id,
        SUM(CASE WHEN r.status='ACTIVE' AND (r.expires_at IS NULL OR r.expires_at>now())
                 THEN GREATEST(0,r.qty_reserved-r.qty_consumed) ELSE 0 END) AS active_hold,
        SUM(CASE
          WHEN r.status='CONSUMED' AND r.of_id IS NOT NULL AND r.source_type IN ('OF_COMPONENT','OF')
            AND r.qty_consumed=r.qty_reserved THEN
            GREATEST(0,r.qty_reserved-COALESCE((
              SELECT SUM(original.qty)
              FROM public.of_material_consumptions original
              JOIN public.of_material_consumptions inverse
                ON inverse.id=original.compensated_by_id AND inverse.compensates_id=original.id
              JOIN public.stock_movements movement
                ON movement.id=inverse.stock_movement_id AND movement.reversal_of_id=original.stock_movement_id
              WHERE original.reservation_id=r.id AND original.of_id=r.of_id AND original.lot_id=r.lot_id
                AND original.article_id=r.article_id AND original.status='COMPENSATED'
                AND inverse.status='POSTED' AND inverse.qty=original.qty AND inverse.of_id=original.of_id
                AND inverse.article_id=original.article_id AND inverse.lot_id=original.lot_id
                AND inverse.unit_code=original.unit_code
                AND movement.status::text='POSTED' AND movement.movement_type::text='IN'
                AND movement.source_document_type='STOCK_COMPENSATION' AND movement.posted_at>r.consumed_at
            ),0))
          WHEN r.status='CONSUMED' OR (r.status='ACTIVE' AND (r.expires_at IS NULL OR r.expires_at>now())) THEN r.qty_reserved
          ELSE r.qty_consumed END) AS committed
      FROM public.stock_reservations r
      WHERE r.lot_id=${lot} AND (r.status IN ('ACTIVE','CONSUMED') OR r.qty_consumed>0)
      GROUP BY r.stock_batch_id`;
}

// Read projection only. Keep the 225 view's physical counts and column names.
// Filter and paginate AFTER applying the lot ceiling. A scoped request must still
// count commitments and stock in every other warehouse of this same return.
// The operational quality gate and the posting locks remain authoritative.
export const RETURN_AWARE_STOCK_SQL = `(
  SELECT availability.id, availability.availability_id, availability.stock_level_id,
    availability.stock_batch_id, availability.article_id, availability.warehouse_id,
    availability.location_id, availability.unit_id, availability.managed_in_stock,
    availability.lot_id, availability.lot_code, availability.lot_status,
    availability.qty_total, availability.qty_on_hand, availability.qty_reserved, availability.qty_depreciated,
    availability.qty_quarantine + availability.qty_available -
      CASE WHEN cr.lot_id IS NOT NULL THEN COALESCE(eligible.free_qty,0)
           WHEN checked.id IS NOT NULL THEN COALESCE(remaining.free_qty,0)
           ELSE availability.qty_available END AS qty_quarantine,
    availability.qty_blocked,
    CASE WHEN cr.lot_id IS NOT NULL THEN COALESCE(eligible.free_qty,0)
         WHEN checked.id IS NOT NULL THEN COALESCE(remaining.free_qty,0)
         ELSE availability.qty_available END AS qty_available,
    availability.qty_scrap_recorded, availability.updated_at
  FROM public.v_stock_availability_225 availability
${returnCeilingSql(false)}
  LEFT JOIN LATERAL (${currentPartialRecheck("availability.lot_id")}) checked
    ON cr.lot_id IS NULL AND availability.lot_status='LIBERE' AND availability.qty_available>0
  LEFT JOIN LATERAL (
    -- Deduct the same reservations as the operational gate, then allocate
    -- the lot ceiling once across positions before the warehouse filter.
    WITH commitments AS (${lotCommitments("checked.lot_id")})
    SELECT LEAST(availability.qty_available, GREATEST(0, checked.qty_released
      - COALESCE(checked.qty_consumed,0) - COALESCE((SELECT SUM(committed) FROM commitments),0)
      - COALESCE((SELECT SUM(GREATEST(0,b.qty_total-b.qty_reserved-b.qty_depreciated))
          FROM public.stock_batches b
          WHERE b.lot_id=checked.lot_id AND b.id<availability.stock_batch_id),0))) AS free_qty
    WHERE checked.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.quality_release_decision d
      WHERE d.quality_control_id=checked.id AND d.object_type='LOT'
        AND d.object_id=checked.lot_id::text AND d.decision='PARTIAL'
        AND upper(trim(d.unite))=upper(trim(checked.unite))
    )
  ) remaining ON true
)`;

// Both queries use exactly the same release, hold, consumption and placement
// rules. A preview substitutes the two in-memory sets of physical positions
// and the proposed direct issue. No request parameter is interpolated.
export const RETURN_MOVEMENT_CEILING_SQL = returnCeilingSql(true);

function returnCeilingSql(preview: boolean): string {
  const positions = preview ? `preview_positions b
      LEFT JOIN public.emplacements e ON e.location_id=b.location_id` : `public.stock_batches b
      JOIN public.stock_levels s ON s.id=b.stock_level_id
      LEFT JOIN public.emplacements e ON e.location_id=s.location_id`;
  const matchPosition = preview
    ? "(p.id=availability.stock_batch_id OR (p.id IS NULL AND p.location_id=availability.location_id))"
    : "p.id=availability.stock_batch_id";
  return `  LEFT JOIN public.delivery_customer_returns cr
    ON cr.lot_id=availability.lot_id AND availability.lot_status='LIBERE' AND availability.qty_available>0
  LEFT JOIN LATERAL (
    -- Only a return with free physical stock needs this calculation. A missing
    -- control, decision or placement never falls back to the gross quantity.
    WITH commitments AS (
      ${lotCommitments("cr.lot_id")}
    ), positions AS (
      -- A piece already outside quarantine has priority. Only a live reservation
      -- on that same batch can offset its physical presence. Break ties once by
      -- batch so a release held in two protected locations is never counted twice.
      SELECT b.id, ${preview ? "b.location_id, " : ""}e.location_type,
        SUM(CASE WHEN e.location_type='SCRAP' THEN 0
                 WHEN e.location_type='QUARANTINE' THEN GREATEST(0,b.qty_total-b.qty_reserved-b.qty_depreciated)
                 ELSE GREATEST(0,b.qty_total-LEAST(b.qty_reserved,COALESCE(h.active_hold,0))) END)
          OVER (ORDER BY CASE WHEN e.location_type IN ('QUARANTINE','SCRAP') THEN 1 ELSE 0 END,
                         b.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_qty
      FROM ${positions}
      LEFT JOIN commitments h ON h.stock_batch_id=b.id
      WHERE b.lot_id=cr.lot_id AND b.qty_total>0${preview ? " AND b.applied=availability.applied" : ""}
    ), recheck AS (
      SELECT q.id,q.qty_released,q.validation_date FROM public.quality_control q
      WHERE q.lot_id=cr.lot_id AND q.source_type='LOT' AND q.source_id=cr.lot_id::text
        AND q.trigger_type='RECHECK' AND q.status::text<>'CANCELLED'
      ORDER BY q.control_date DESC,q.id DESC LIMIT 1
    ), applicable AS (
      -- A conforming allocation check cannot replace a whole-lot release.
      SELECT return_check.id,return_check.qty_released,return_check.qty_consumed,return_check.unite,return_check.validation_date,return_check.verdict
      FROM public.quality_control return_check
      WHERE (return_check.lot_id=cr.lot_id OR (return_check.source_type='LOT' AND return_check.source_id=cr.lot_id::text))
        AND return_check.status::text<>'CANCELLED'
        AND NOT COALESCE((
          return_check.trigger_type='LOT_RELEASE' AND return_check.delivery_allocation_id IS NOT NULL
          AND return_check.status::text='VALIDATED' AND return_check.validation_date IS NOT NULL
          AND return_check.verdict='CONFORME' AND return_check.qty_released=return_check.qty_population
          AND return_check.qty_held=0 AND return_check.qty_consumed=0
          AND EXISTS (
            SELECT 1 FROM public.quality_control whole
            WHERE whole.lot_id=cr.lot_id AND whole.delivery_allocation_id IS NULL
              AND whole.status::text<>'CANCELLED' AND whole.unite=return_check.unite
              AND (whole.control_date,whole.id)<(return_check.control_date,return_check.id)
          )
        ),false)
      ORDER BY return_check.control_date DESC,return_check.id DESC LIMIT 1
    )
    SELECT LEAST(availability.qty_available, GREATEST(0,
      LEAST(cr.quantity,COALESCE(recheck.qty_released,0),COALESCE(applicable.qty_released,0))
      - GREATEST(COALESCE(applicable.qty_consumed,0),
          COALESCE((SELECT SUM(q.qty_consumed) FROM public.quality_control q WHERE q.lot_id=cr.lot_id),0))
      - COALESCE((SELECT SUM(committed) FROM commitments),0) - COALESCE(p.prior_qty,0)${preview ? " - availability.direct_issue" : ""}
    )) AS free_qty
    FROM positions p CROSS JOIN recheck CROSS JOIN applicable
    JOIN public.lots lot ON lot.id=cr.lot_id
    LEFT JOIN LATERAL (
      SELECT d.status,d.valid_to FROM public.quality_release_decision rd
      JOIN public.quality_derogation d ON d.id=rd.derogation_id
      WHERE rd.quality_control_id=applicable.id
      ORDER BY rd.decided_at DESC,rd.id DESC LIMIT 1
    ) concession ON true
    WHERE cr.lot_id IS NOT NULL AND ${matchPosition} AND p.location_type<>'SCRAP'
      AND (lot.expiry_at IS NULL OR lot.expiry_at::date >= (now() AT TIME ZONE 'Europe/Paris')::date)
      AND recheck.validation_date IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.quality_release_decision d WHERE d.quality_control_id=recheck.id
          AND d.object_type='LOT' AND d.object_id=cr.lot_id::text AND d.decision IN ('FULL','PARTIAL')
          AND upper(trim(d.unite))=upper(trim(cr.unit))
      )
      AND applicable.validation_date IS NOT NULL AND applicable.verdict<>'EN_ATTENTE'
      AND upper(trim(applicable.unite))=upper(trim(cr.unit))
      AND (concession.status IS NULL OR concession.status::text NOT IN ('EXPIRED','REVOKED'))
      AND (concession.valid_to IS NULL OR concession.valid_to>=now())
      AND NOT EXISTS (
        SELECT 1 FROM public.non_conformity nc WHERE nc.lot_id=cr.lot_id
          AND nc.status::text NOT IN ('CLOSED','CANCELLED')
          AND NOT EXISTS (SELECT 1 FROM public.non_conformity_dispositions d WHERE d.non_conformity_id=nc.id)
      )
  ) eligible ON true`;
}
