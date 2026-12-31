import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { repoGetStockAnalytics } from "./stock-reporting.repository";
import { repoListStockReservations } from "./stock-reservation.repository";
import { repoListStockAlerts } from "./stock-alerts.repository";
import { repoListArticles } from "./stock-article-lifecycle.repository";
import { listAnalyticsQuerySchema, listArticlesQuerySchema, listStockAlertsQuerySchema } from "../validators/stock.validators";
import { listStockReservationsQuerySchema } from "../validators/stock-reservation.validators";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_ALERTS_POSTGRES_TEST === "1" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  && url.pathname === "/cerp_alerts_fixture";

describe.skipIf(!isolated)("Alertes de stock sur une copie de la base éphémère", () => {
  afterAll(async () => { await pool.end() })
  const stats = (magasin_id?: string) => repoGetStockAnalytics(listAnalyticsQuerySchema.parse({ magasin_id }))

  it("additionne les lots du même article dans le même rayon avant la comparaison au minimum", async () => {
    const { rows: levels } = await pool.query(`
      SELECT b.stock_level_id, e.magasin_id, SUM(b.qty_available)::float8 AS qty
      FROM public.v_stock_availability_225 b JOIN public.emplacements e ON e.location_id = b.location_id
      WHERE b.managed_in_stock GROUP BY b.stock_level_id, e.magasin_id
      HAVING MIN(b.qty_available) = 0 AND COUNT(*) > 1 ORDER BY SUM(b.qty_available), b.stock_level_id`)
    const covered = levels.find(row => row.qty > 0)
    const empty = levels.filter(row => row.qty === 0 && row.magasin_id === covered.magasin_id)
    expect(empty.length).toBeGreaterThan(1)
    const scope = covered.magasin_id
    const initial = await stats(scope)
    await pool.query("UPDATE public.stock_levels SET min_qty = $1 WHERE id = $2", [covered.qty, covered.stock_level_id])
    const enough = await stats(scope)
    expect(enough.kpis.ruptures_count).toBe(initial.kpis.ruptures_count)
    expect(enough.kpis.below_minimum_count).toBe(initial.kpis.below_minimum_count)
    await pool.query("UPDATE public.stock_levels SET min_qty = $1 WHERE id = $2", [covered.qty + 1, covered.stock_level_id])
    await pool.query("UPDATE public.stock_levels SET min_qty = 1 WHERE id = ANY($1::uuid[])", [empty.map(row => row.stock_level_id)])
    const low = await stats(scope)
    expect(low.kpis.below_minimum_count).toBe(initial.kpis.below_minimum_count + 1)
    expect(low.kpis.ruptures_count).toBe(initial.kpis.ruptures_count + empty.length)
    const list = (kind: string, page = 1, magasin_id = scope) =>
      repoListStockAlerts(listStockAlertsQuerySchema.parse({ kind, page, magasin_id, pageSize: 1 }))
    const first = await list("OUT_OF_STOCK")
    expect(first.total).toBe(low.kpis.ruptures_count)
    const all = await Promise.all(Array.from({ length: first.total }, (_, i) => list("OUT_OF_STOCK", i + 1)))
    expect(all.map(result => result.items[0].id).sort()).toEqual(empty.map(row => row.stock_level_id).sort())
    const below = await list("BELOW_MINIMUM")
    expect(below.items).toMatchObject([{ kind: "BELOW_MINIMUM", qty_available: covered.qty,
      min_qty: covered.qty + 1, unit_code: expect.any(String), id: covered.stock_level_id }])
    const other = (await pool.query("SELECT magasin_id FROM public.emplacements WHERE magasin_id <> $1 LIMIT 1", [scope])).rows[0]
    expect(await list("BELOW_MINIMUM", 1, other.magasin_id)).toMatchObject({ total: 0, items: [] })
    const held = await repoListStockAlerts(listStockAlertsQuerySchema.parse({ kind: "HELD_LOT" }))
    expect(held.total).toBe((await stats()).kpis.quarantine_lots_count)
    expect(held.total).toBeGreaterThan(0)
    expect(new Set(held.items.map(item => item.id)).size).toBe(held.total)
    const article = below.items[0]
    const articles = await repoListArticles(listArticlesQuerySchema.parse({ q: article.article_code }))
    expect(articles.items.find(row => row.id === article.article_id)).toMatchObject({ stock_unit_code: expect.any(String) })
  })

  it("distingue l’échéance, le manque de matière et le solde d’une réservation déjà entamée", async () => {
    const { rows } = await pool.query(`
      SELECT r.id, r.stock_batch_id, e.magasin_id
      FROM public.stock_reservations r JOIN public.emplacements e ON e.location_id = r.location_id
      WHERE r.status = 'ACTIVE' AND r.qty_consumed = 0 AND r.stock_batch_id IS NOT NULL
      ORDER BY r.id LIMIT 4`)
    expect(rows.length).toBe(4)
    const magasin_id = rows[0].magasin_id
    const alerts = () => repoListStockReservations(listStockReservationsQuerySchema.parse({
      magasin_id, at_risk: "1", status: "ACTIVE", sortBy: "expires_at", sortDir: "asc",
    }))
    expect((await alerts()).items).toHaveLength(0)
    await pool.query("UPDATE public.stock_reservations SET expires_at = now() + interval '1 day' WHERE id = $1", [rows[0].id])
    await pool.query("UPDATE public.stock_reservations SET expires_at = now() + interval '8 days' WHERE id = $1", [rows[1].id])
    await pool.query("UPDATE public.stock_batches SET qty_total = 0.5, qty_reserved = 0.5 WHERE id = ANY($1::uuid[])",
      [[rows[2].stock_batch_id, rows[3].stock_batch_id]])
    await pool.query("UPDATE public.stock_reservations SET qty_consumed = 0.5, qty_prepared = 0.5 WHERE id = $1", [rows[3].id])
    const result = await alerts()
    expect(result.items).toMatchObject([
      { id: rows[0].id, risk_reason: "EXPIRING", qty_remaining: 1 },
      { id: rows[2].id, risk_reason: "STOCK", qty_remaining: 1 },
    ])
    expect((await stats(magasin_id)).kpis.at_risk_reservations_count).toBe(2)
    const full = await repoListStockReservations(listStockReservationsQuerySchema.parse({ magasin_id, status: "ACTIVE" }))
    expect(full.items.find(row => row.id === rows[3].id)).toMatchObject({ qty_remaining: 0.5, risk_reason: null })
  })
})
