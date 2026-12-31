import type { StockAnalytics, StockQuantityGroup, StockUnitSummary } from "../types/stock.types";

type UnitIdentity = { unit_id: string | null; unit_code: string | null };
type Position = NonNullable<StockQuantityGroup["position"]>;
export type StockPositionTotals = Pick<StockAnalytics["kpis"], keyof Position | "articles_count" | "stock_managed_articles"> & {
  positions?: Array<Position & UnitIdentity>;
};
export type StockSeriesRow<K extends keyof StockAnalytics["series"]> = StockAnalytics["series"][K][number] & Partial<UnitIdentity> & {
  all_units?: boolean;
};

// GROUPING SETS distinguishes the all-units compatibility rows from rows
// where the movement itself has no reliable unit. Never guess from the article.
export function stockUnitSummary(
  positions: StockPositionTotals["positions"],
  dates: Array<StockSeriesRow<"net_by_date">>,
  articles: Array<StockSeriesRow<"top_articles">>,
): { series: StockAnalytics["series"]; units: StockUnitSummary } {
  const groups = new Map<string, StockQuantityGroup>();
  const series: StockAnalytics["series"] = { net_by_date: [], top_articles: [] };
  let incomplete_positions = !positions;
  let incomplete_movements = false;
  function find(row: Partial<UnitIdentity>) {
    const id = row.unit_id;
    const code = row.unit_code?.trim();
    if (!id || !code) return null;
    const saved = groups.get(id);
    if (saved) return saved.unit_code === code ? saved : null;
    const next: StockQuantityGroup = { unit_id: id, unit_code: code, position: null, net_by_date: [], top_articles: [] };
    groups.set(id, next);
    return next;
  }
  for (const row of positions ?? []) {
    const group = find(row);
    if (!group) { incomplete_positions = true; continue; }
    const { qty_on_hand, qty_reserved, qty_available } = row;
    group.position = { qty_on_hand, qty_reserved, qty_available };
  }
  for (const { all_units, unit_id, unit_code, ...row } of dates) {
    if (all_units !== false) { series.net_by_date.push(row); continue; }
    const group = find({ unit_id, unit_code });
    if (group) group.net_by_date.push(row);
    else incomplete_movements = true;
  }
  for (const { all_units, unit_id, unit_code, ...row } of articles) {
    if (all_units !== false) { series.top_articles.push(row); continue; }
    const group = find({ unit_id, unit_code });
    if (group) group.top_articles.push(row);
    else if (row.qty_moved) incomplete_movements = true;
  }
  return {
    series,
    units: {
      groups: [...groups.values()].sort((a,b) => a.unit_code.localeCompare(b.unit_code, "fr") || a.unit_id.localeCompare(b.unit_id)),
      incomplete_positions,
      incomplete_movements,
    },
  };
}
