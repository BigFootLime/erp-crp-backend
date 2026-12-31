import db from "../../../config/database";
import type { ListStockAlertsQueryDTO } from "../validators/stock.validators";
import type { StockAlertItem } from "../types/stock.types";
import { RETURN_AWARE_STOCK_SQL } from "./customer-return-availability.sql";

// min_qty belongs to an article at a location. A depleted lot is not a stockout
// if another usable batch is available at that same location.
export function stockAlertSources(filterByStore: boolean) {
  return `scoped_availability AS (
    SELECT availability.stock_level_id, availability.article_id, availability.location_id,
      availability.unit_id, availability.lot_id, availability.lot_status, availability.qty_quarantine,
      availability.qty_on_hand, availability.qty_available, level.managed_in_stock, level.min_qty
    FROM ${RETURN_AWARE_STOCK_SQL} availability
    JOIN public.stock_levels level ON level.id = availability.stock_level_id
    LEFT JOIN public.emplacements e ON e.location_id = availability.location_id
    ${filterByStore ? "WHERE e.magasin_id = $1::uuid" : ""}
  ),
  low_levels AS (
    SELECT stock_level_id, article_id, location_id, unit_id, min_qty, SUM(qty_available) AS qty_available,
      CASE WHEN SUM(qty_available) <= 0 THEN 'OUT_OF_STOCK' ELSE 'BELOW_MINIMUM' END AS kind
    FROM scoped_availability
    WHERE managed_in_stock AND min_qty > 0
    GROUP BY stock_level_id, article_id, location_id, unit_id, min_qty
    HAVING SUM(qty_available) < min_qty
  ),
  held_lots AS (
    SELECT lot_id, COUNT(DISTINCT location_id)::int AS locations_count
    FROM scoped_availability
    WHERE lot_id IS NOT NULL AND qty_on_hand > 0
      AND (lot_status IN ('EN_ATTENTE', 'QUARANTAINE', 'BLOQUE') OR qty_quarantine > 0)
    GROUP BY lot_id
  )`;
}

export async function repoListStockAlerts(filters: ListStockAlertsQueryDTO) {
  const { kind, magasin_id = null, page, pageSize } = filters;
  // Only the requested category is materialized. Keep the count and the page in one snapshot.
  const source = kind === "HELD_LOT" ? `
    SELECT lot.id::text AS id, lot.article_id::text AS article_id, lot.lot_code, lot.lot_status,
      held.locations_count
    FROM held_lots held JOIN public.lots lot ON lot.id = held.lot_id
  ` : `
    SELECT b.stock_level_id::text AS id, b.article_id::text AS article_id,
      b.qty_available::float8 AS qty_available, b.min_qty::float8 AS min_qty, u.code AS unit_code,
      COALESCE(e.code, loc.code) AS emplacement_code, COALESCE(m.code, m.code_magasin, w.code) AS magasin_code
    FROM low_levels b
    LEFT JOIN public.units u ON u.id = b.unit_id
    LEFT JOIN public.locations loc ON loc.id = b.location_id
    LEFT JOIN public.emplacements e ON e.location_id = b.location_id
    LEFT JOIN public.magasins m ON m.id = e.magasin_id
    LEFT JOIN public.stock_levels level ON level.id = b.stock_level_id
    LEFT JOIN public.warehouses w ON w.id = level.warehouse_id
    WHERE b.kind = $2::text
  `;
  const result = await db.query<{ items: StockAlertItem[]; total: number }>(`
    WITH ${stockAlertSources(!!magasin_id)},
    selected AS (${source}),
    matches AS (
      SELECT selected.*, $2::text AS kind, a.code AS article_code, a.designation AS article_designation
      FROM selected JOIN public.articles a ON a.id = selected.article_id::uuid
    ),
    visible AS (SELECT * FROM matches ORDER BY article_code, id LIMIT $3 OFFSET $4)
    SELECT $1::uuid AS magasin_id, (SELECT COUNT(*)::int FROM matches) AS total,
      COALESCE(jsonb_agg(visible ORDER BY article_code, id), '[]'::jsonb) AS items
    FROM visible`, [magasin_id, kind, pageSize, (page - 1) * pageSize]);
  return { ...result.rows[0], kind, magasin_id, page, pageSize };
}
