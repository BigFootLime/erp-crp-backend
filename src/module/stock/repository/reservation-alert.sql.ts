// The list and the counter must resolve the same physical position. The unique
// article/location and level/lot indexes also cover reservations without a stored level id.
export const RESERVATION_POSITION_SQL = `
  LEFT JOIN public.stock_levels reservation_level
    ON reservation_level.article_id = reservation.article_id
    AND reservation_level.location_id = reservation.location_id
    AND (reservation.stock_level_id IS NULL OR reservation_level.id = reservation.stock_level_id)
  LEFT JOIN public.stock_batches reservation_batch
    ON reservation_batch.stock_level_id = reservation_level.id
    AND reservation_batch.lot_id = reservation.lot_id
    AND (reservation.stock_batch_id IS NULL OR reservation_batch.id = reservation.stock_batch_id)
`;

export const RESERVED_REMAINING_SQL = "GREATEST(0, reservation.qty_reserved - reservation.qty_consumed)";

// The physical test includes the stock held by the reservation itself.
// Subtracting all holds again would mark a fully allocated batch as missing.
export const RESERVATION_ALERT_SQL = `CASE
  WHEN reservation.status <> 'ACTIVE' OR ${RESERVED_REMAINING_SQL} <= 0 THEN NULL
  WHEN reservation.expires_at <= now() THEN 'EXPIRED'
  WHEN COALESCE(CASE
    WHEN reservation.lot_id IS NOT NULL OR reservation.stock_batch_id IS NOT NULL
      THEN reservation_batch.qty_total - reservation_batch.qty_depreciated
    ELSE reservation_level.qty_total - reservation_level.qty_depreciated
  END, 0) < ${RESERVED_REMAINING_SQL} THEN 'STOCK'
  WHEN reservation.expires_at <= now() + interval '7 days' THEN 'EXPIRING'
  ELSE NULL
END`;
