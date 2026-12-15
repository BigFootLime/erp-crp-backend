import { describe, expect, it } from "vitest";
import { generateAffairesV3Schema } from "../validators/commande-client.validators";
import { deliveryStrategy, describeDelivery, planDeliveryGroups } from "./commande-delivery-groups";

function launch(body: Record<string, unknown> = {}) {
  return generateAffairesV3Schema.parse({ params: { id: "35" }, body }).body;
}
function line(id: number, ordered: number, stock = ordered, production = ordered - stock) {
  return { commande_ligne_id: id, qty_ordered: ordered, qty_from_stock: stock, qty_to_produce: production };
}

const dates = new Map<number, string | null>([
  [78, "2027-03-19"], [79, "2027-03-26"], [80, "2027-04-02"], [81, "2027-03-19"], [82, null],
]);
const demand = [line(80, 10), line(78, 7), line(79, 11)];

describe("CMD-08 – départs par date de livraison", () => {
  it.each([{}, { livraison_count: 3 }, { delivery_grouping: "BY_DATE", decision: null }])(
    "répartit S04 dans l'ordre des dates, indépendamment du compteur de l'ancien client (%j)", body => {
      const plan = planDeliveryGroups(demand, dates, deliveryStrategy(launch(body), false));
      expect(plan.map(group => describeDelivery(group.lines, dates))).toEqual([
        { due_date: "2027-03-19", commande_ligne_ids: [78], quantity: 7 },
        { due_date: "2027-03-26", commande_ligne_ids: [79], quantity: 11 },
        { due_date: "2027-04-02", commande_ligne_ids: [80], quantity: 10 },
      ]);
      expect(demand.map(row => row.commande_ligne_id)).toEqual([80, 78, 79]);
    },
  );

  it("réunit les dates égales, puis les lignes sans date à la fin", () => {
    const plan = planDeliveryGroups([line(82, 0.1), line(81, 3), line(78, 7), line(83, 0.2)], dates, "BY_DATE");
    expect(plan.map(group => describeDelivery(group.lines, dates))).toEqual([
      { due_date: "2027-03-19", commande_ligne_ids: [81, 78], quantity: 10 },
      { due_date: null, commande_ligne_ids: [82, 83], quantity: 0.3 },
    ]);
  });

  it("conserve le stock et le reliquat de fabrication avec la date, sans inclure le surplus dans la livraison", () => {
    const partial = line(78, 7, 3, 5);
    const strategy = deliveryStrategy(launch({ decision: null, delivery_grouping: "BY_DATE" }), false);
    const groups = planDeliveryGroups([partial, line(79, 11, 0)], dates, strategy);
    expect(groups[0]).toEqual({ part: "ORDER", lines: [partial] });
    expect(describeDelivery(groups[0].lines, dates).quantity).toBe(7);
    expect(groups[1].lines[0].qty_to_produce).toBe(11);
  });

  it.each([{ delivery_grouping: "TOGETHER" }, { decision: "SHIP_ALL_TOGETHER" },
    { decision: "SHIP_ALL_TOGETHER", delivery_grouping: "BY_DATE" }])("garde le départ unique explicite (%j)", body => {
    const groups = planDeliveryGroups(demand, dates, deliveryStrategy(launch(body), false));
    expect(groups).toHaveLength(1);
    expect(describeDelivery(groups[0].lines, dates)).toEqual({ due_date: null, commande_ligne_ids: [80, 78, 79], quantity: 28 });
  });

  it("donne la priorité au disponible puis au solde, en conservant le surplus à fabriquer", () => {
    const strategy = deliveryStrategy(launch({ decision: "SHIP_AVAILABLE_NOW", delivery_grouping: "BY_DATE" }), true);
    const groups = planDeliveryGroups([line(78, 7, 3, 5), line(79, 11), line(80, 10, 0)], dates, strategy);
    expect(groups).toEqual([
      { part: "STOCK", lines: [line(78, 3), line(79, 11)] },
      { part: "PRODUCTION", lines: [line(78, 4, 0, 5), line(80, 10, 0)] },
    ]);
    expect(groups.map(group => describeDelivery(group.lines, dates).quantity)).toEqual([14, 14]);
  });

  it("ne limite pas les dates réelles au maximum historique de livraison_count", () => {
    const lines = Array.from({ length: 12 }, (_, i) => line(i + 10, 1));
    const days = new Map(lines.map(row => [row.commande_ligne_id, "2027-05-" + row.commande_ligne_id]));
    expect(planDeliveryGroups(lines, days, deliveryStrategy(launch({ livraison_count: 10 }), false))).toHaveLength(12);
    expect(() => launch({ livraison_count: 11 })).toThrow();
    expect(() => launch({ delivery_grouping: "ANY" })).toThrow();
  });
});
