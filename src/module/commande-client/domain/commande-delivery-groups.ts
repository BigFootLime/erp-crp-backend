import type { GenerateAffairesV3BodyDTO } from "../validators/commande-client.validators";

type Grouping = NonNullable<GenerateAffairesV3BodyDTO["delivery_grouping"]>;
export type DeliveryStrategy = Grouping | "STOCK_FIRST";
type Demand = { commande_ligne_id: number; qty_ordered: number };
type PlanLine = Demand & { qty_from_stock: number; qty_to_produce: number };
type DueDates = ReadonlyMap<number, string | null>;

export function deliveryStrategy(
  request: Pick<GenerateAffairesV3BodyDTO, "decision" | "delivery_grouping">,
  separateStock: boolean,
): DeliveryStrategy {
  if (separateStock) return "STOCK_FIRST";
  if (request.decision === "SHIP_ALL_TOGETHER" || request.delivery_grouping === "TOGETHER") return "TOGETHER";
  return "BY_DATE";
}

export function describeDelivery(lines: readonly Demand[], dates: DueDates) {
  const due = new Set(lines.map(line => dates.get(line.commande_ligne_id) ?? null));
  return {
    due_date: due.size === 1 ? [...due][0] ?? null : null,
    commande_ligne_ids: lines.map(line => line.commande_ligne_id),
    // Sum the commercial demand only. Manufacturing can include extra pieces for free stock.
    quantity: Number(lines.reduce((sum, line) => sum + Number(line.qty_ordered), 0).toFixed(9)),
  };
}

/** Keep the original line order for stock allocation. Sort only the delivery groups by civil date. */
export function planDeliveryGroups<T extends PlanLine>(
  lines: readonly T[], dates: DueDates, strategy: DeliveryStrategy,
): Array<{ part: "ORDER" | "STOCK" | "PRODUCTION"; lines: T[] }> {
  if (strategy === "STOCK_FIRST") {
    const stock = lines.filter(line => line.qty_from_stock > 1e-9).map(line => ({
      ...line, qty_ordered: line.qty_from_stock, qty_to_produce: 0,
    }));
    const production = lines.map(line => ({
      ...line, qty_ordered: Math.max(0, line.qty_ordered - line.qty_from_stock), qty_from_stock: 0,
    })).filter(line => line.qty_ordered > 1e-9 || line.qty_to_produce > 1e-9);
    return [{ part: "STOCK", lines: stock }, { part: "PRODUCTION", lines: production }];
  }
  if (strategy === "TOGETHER") return [{ part: "ORDER", lines: [...lines] }];

  const byDate = new Map<string | null, T[]>();
  for (const line of lines) {
    const key = dates.get(line.commande_ligne_id) ?? null;
    const group = byDate.get(key);
    if (group) group.push(line);
    else byDate.set(key, [line]);
  }
  return [...byDate.entries()]
    .sort(([a],[b]) => a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1)
    .map(([, group]) => ({ part: "ORDER", lines: group }));
}
