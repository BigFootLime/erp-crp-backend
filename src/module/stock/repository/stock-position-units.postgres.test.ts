import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { repoGetStockAnalytics, repoListConsolidatedInventory, repoListMovements } from "./stock-reporting.repository";
import { repoListStockReservations } from "./stock-reservation.repository";
import { listStockReservationsQuerySchema } from "../validators/stock-reservation.validators";
import { listAnalyticsQuerySchema, listConsolidatedInventoryQuerySchema, listMovementsQuerySchema } from "../validators/stock.validators";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  process.env.CERP_STOCK_POSITIONS_TEST === "1" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";

describe.skipIf(!isolated)("Lecture des positions en unités de stock sur la base de recette jetable", () => {
  afterAll(async () => { await pool.end(); });

  it("ne classe pas les réservations d’un autre magasin en manque de matière", async () => {
    const empty = (await pool.query(`
      SELECT e.magasin_id::text FROM public.emplacements e
      LEFT JOIN public.stock_reservations r ON r.location_id = e.location_id AND r.status = 'ACTIVE'
      GROUP BY e.magasin_id HAVING COUNT(r.id) = 0 LIMIT 1`)).rows[0]
    expect(empty?.magasin_id).toBeTruthy()
    const active = await repoListStockReservations(listStockReservationsQuerySchema.parse({ status: "ACTIVE" }))
    expect(active.total).toBeGreaterThan(0)
    const here = await repoListStockReservations(listStockReservationsQuerySchema.parse({ ...empty, status: "ACTIVE" }))
    expect(here.total).toBe(0)
    const scope = await repoGetStockAnalytics(listAnalyticsQuerySchema.parse({ ...empty, with_units: "true" }))
    expect(scope.kpis.at_risk_reservations_count).toBe(here.total)
  })

  it("retrouve les unités de réservation et les alertes sur le même périmètre que les indicateurs", async () => {
    const expected = (await pool.query(`
      SELECT r.id::text, u.code AS unit_code, e.magasin_id::text
      FROM public.stock_reservations r JOIN public.stock_levels s ON s.id = r.stock_level_id
      JOIN public.units u ON u.id = s.unit_id JOIN public.emplacements e ON e.location_id = r.location_id
      WHERE r.status = 'ACTIVE'`)).rows
    expect(expected.length).toBeGreaterThan(0)
    const scope = { magasin_id: expected[0].magasin_id, status: "ACTIVE" }
    const rows = await repoListStockReservations(listStockReservationsQuerySchema.parse(scope))
    for (const row of expected.filter(row => row.magasin_id === scope.magasin_id)) {
      expect(rows.items.find(item => item.id === row.id)).toMatchObject(row)
    }
    const alerts = await repoListStockReservations(listStockReservationsQuerySchema.parse({ ...scope, at_risk: "1" }))
    const stats = await repoGetStockAnalytics(listAnalyticsQuerySchema.parse({ magasin_id: scope.magasin_id }))
    expect(alerts.total).toBe(stats.kpis.at_risk_reservations_count)
  })

  it("inclut les mouvements du dernier jour avec leur unité, sans doublon si les horaires coïncident", async () => {
    const expected = (await pool.query(`
      SELECT m.id::text AS id, u.code AS unit_code,
        to_char(m.effective_at AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS day
      FROM public.stock_movements m JOIN public.stock_levels s ON s.id = m.stock_level_id
      JOIN public.units u ON u.id = s.unit_id WHERE m.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
      ORDER BY m.effective_at DESC, m.id ASC`)).rows
    expect(expected.length).toBeGreaterThan(0)
    const day = expected[0].day
    const list = (page: number) => repoListMovements(listMovementsQuerySchema.parse({ from: day, to: day, page, pageSize: 4 }))
    const today = expected.filter(row => row.day === day)
    const first = await list(1)
    expect(first.total).toBe(today.length)
    const rows = [...first.items]
    for (let page = 2; page <= Math.ceil(today.length / 4); page++) rows.push(...(await list(page)).items)
    expect(rows).toMatchObject(today.map(({ id, unit_code }) => ({ id, unit_code })))
  })

  it("retrouve sur chaque page l’unité portée par la position, sans omettre ni répéter un lot", async () => {
    const expected = (await pool.query(`SELECT b.availability_id::text AS position_id,
      u.code::text AS unit_code, b.lot_id::text AS lot_id, b.qty_total::float8 AS qty_total
      FROM public.v_stock_availability_225 b LEFT JOIN public.units u ON u.id=b.unit_id`)).rows;
    expect(new Set(expected.map(row=>row.unit_code)).size).toBeGreaterThan(1);
    const list = (page:number) => repoListConsolidatedInventory(listConsolidatedInventoryQuerySchema.parse({
      page, pageSize:5, sortBy:"qty_available", sortDir:"asc",
    }));
    const first = await list(1);
    expect(first.total).toBe(expected.length);
    const items = [...first.items];
    for (let page=2;page<=Math.ceil(first.total/5);page++) items.push(...(await list(page)).items);
    expect(items).toHaveLength(expected.length);
    for(const row of expected) expect(items.find(item=>item.position_id===row.position_id)).toMatchObject(row);
  });
  it("sépare les unités et garde le dernier jour dans les flux sans dater la position", async () => {
    const positions = (await pool.query(`
      SELECT u.code::text AS unit_code, SUM(b.qty_total)::float8 AS qty_on_hand,
             SUM(b.qty_reserved)::float8 AS qty_reserved
      FROM public.v_stock_availability_225 b JOIN public.units u ON u.id = b.unit_id
      GROUP BY u.code ORDER BY u.code`)).rows
    expect(positions.length).toBeGreaterThan(1)
    const source = (await pool.query(`
      SELECT u.code AS unit_code, e.magasin_id::text AS magasin_id,
             to_char(m.effective_at AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS day,
             SUM(ABS(m.qty))::float8 AS qty_in
      FROM public.stock_movements m JOIN public.stock_levels s ON s.id = m.stock_level_id
      JOIN public.units u ON u.id = s.unit_id JOIN public.emplacements e ON e.location_id = s.location_id
      WHERE m.status = 'POSTED' AND m.movement_type = 'IN'
        AND m.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
      GROUP BY u.code, e.magasin_id, day HAVING MIN(m.effective_at::time) > '00:00'
      ORDER BY day DESC LIMIT 1`)).rows[0]
    expect(source).toBeTruthy()
    const {day,magasin_id,unit_code,qty_in} = source
    const read = (scope: object) => repoGetStockAnalytics(listAnalyticsQuerySchema.parse(scope))
    const result = await read({ with_units: "true", from: day, to: day })
    expect(result.series.net_by_date.find(row=>row.date===day)?.qty_in ?? 0).toBeGreaterThanOrEqual(qty_in)
    expect(result.units?.groups).toHaveLength(positions.length)
    for (const {unit_code: code, ...pos} of positions) {
      expect(result.units?.groups.find(row=>row.unit_code===code)?.position).toMatchObject(pos)
    }
    const scoped = await read({ with_units: "1", magasin_id, from: day, to: day })
    const group = scoped.units?.groups.find(row=>row.unit_code===unit_code)
    expect(group?.net_by_date).toMatchObject([{ date:day, qty_in:expect.any(Number) }])
    expect(group!.net_by_date[0].qty_in).toBeGreaterThanOrEqual(qty_in)
    expect(group!.top_articles.length).toBeGreaterThan(0)
    expect(group!.top_articles.length).toBeLessThanOrEqual(8)
    expect(group!.top_articles.every((item,i,rows)=> i===0 || rows[i-1].qty_moved >= item.qty_moved)).toBe(true)
    const earlier = await read({ with_units: "true", magasin_id, from: "2000-01-02", to: "2000-01-02" })
    const unchanged = earlier.units?.groups.find(row=>row.unit_code===unit_code)
    expect(unchanged?.position).toEqual(group?.position)
    expect(unchanged?.net_by_date).toEqual([])
    expect((await read({magasin_id})).units).toBeUndefined()
  });
});
