import { RETURN_AWARE_STOCK_SQL } from "./customer-return-availability.sql";

// These two previews historically use the net stock level, including any
// outstanding shortage. Remove only the unavailable part of customer returns.
export const RETURN_AWARE_PREVIEW_LEVELS_SQL = `(
  SELECT level.id, level.article_id, level.managed_in_stock, level.min_qty,
         level.reorder_qty,
         -- The original stock_levels table has neither optional purchasing field.
         NULLIF(to_jsonb(level)->>'lead_time_days','')::integer AS lead_time_days,
         NULLIF(to_jsonb(level)->>'supplier_id','')::uuid AS supplier_id,
         level.qty_total - level.qty_reserved - COALESCE(returned.held,0) AS usable_qty
  FROM public.stock_levels level
  LEFT JOIN (
    SELECT p.stock_level_id, SUM(GREATEST(0,p.qty_total-p.qty_reserved-p.qty_available)) AS held
    FROM ${RETURN_AWARE_STOCK_SQL} p
    JOIN public.delivery_customer_returns cr ON cr.lot_id=p.lot_id
    GROUP BY p.stock_level_id
  ) returned ON returned.stock_level_id=level.id
)`;
