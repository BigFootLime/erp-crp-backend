import { describe, expect, it, vi } from "vitest";
import { assessDemandStock } from "./industrial-promise.service";
import { CONTRACT_COVERAGE_FIRM_SQL } from "../../client/repository/client-contract-coverage.repository";

const stock = vi.hoisted(() => vi.fn());
vi.mock("../../client/repository/client-contract-coverage-stock.repository", () => ({
  readContractCoverageStock: stock,
}));
vi.mock("../repository/industrial-input.repository", () => ({ readIndustrialRules: async () => [] }));

async function simulation(line: string, allocation: string, qty = "1", free = "0", transit: number | null = 1) {
  const orders = ["A", "B"].map(id => ({
    id, quantity: id === "A" ? "12" : "1", delivered: "0", unit: "U",
    allocations: [{ id: "lot-" + id, quantity: id === "A" ? "12" : "1", delivered: "0" }],
  }));
  stock.mockResolvedValue({
    sources: [
      { id: "commun", kind: "FREE", unit: "U", quantity: free },
      { id: "affecté", kind: "RESERVED", order_line_id: "B", allocation_id: "lot-B", unit: "U", quantity: "1" },
    ],
    issues: [],
  });
  const query = vi.fn(async (sql: string) => {
    if (sql === CONTRACT_COVERAGE_FIRM_SQL) return { rows: orders };
    if (sql.includes("FROM public.articles WHERE")) return { rows: [{ unit: "U" }] };
    if (sql.includes("FROM public.article_client_links")) return { rowCount: 1, rows: [{}] };
    if (sql.includes(" AS dispatch")) return { rows: [{ transit, dispatch: transit === null ? null : "2027-01-15" }] };
    if (sql.includes("needs_review")) return { rows: [{ needs_review: false }] };
    return { rows: [] };
  });
  return assessDemandStock({ query } as never, {
    clientId: "901", articleId: "article", contractId: null, unit: "U", quantity: qty,
    needDate: "2027-01-18", orderLineId: line, allocationId: allocation,
  });
}

describe("Couverture des révisions de commande", () => {
  it("protège la réservation de B même si A attend douze pièces", async () => {
    expect(await simulation("B", "lot-B")).toMatchObject({ available_quantity: "1", capacity_state: "PROVEN" });
    expect(await simulation("A", "lot-A")).toMatchObject({ available_quantity: "0", capacity_state: "UNKNOWN" });
  });

  it("distingue la quantité disponible du délai de transport", async () => {
    const noDate = await simulation("B", "lot-B", "1", "0", null);
    expect(noDate).toMatchObject({
      available_quantity: "1", shortfall_quantity: "0", capacity_state: "UNKNOWN", transit_missing: true,
    });
    expect(noDate.options).not.toContain("PARTIAL_DELIVERY");
    const partly = await simulation("B", "lot-B", "2", "0", null);
    expect(partly).toMatchObject({ shortfall_quantity: "1", transit_missing: true });
    expect(partly.options).toContain("PARTIAL_DELIVERY");
    expect((await simulation("B", "lot-B", "1", "0", 2)).input_revision)
      .not.toBe((await simulation("B", "lot-B")).input_revision);
  });


  it("ne prête pas le lot à une autre livraison et ne le compte jamais deux fois", async () => {
    expect(await simulation("B", "autre")).toMatchObject({ available_quantity: "0", capacity_state: "UNKNOWN" });
    expect(await simulation("B", "lot-B", "2")).toMatchObject({ available_quantity: "1", scenario_code: "PARTIAL_STOCK" });
    expect(await simulation("B", "lot-B", "2", "13")).toMatchObject({ available_quantity: "2", capacity_state: "PROVEN" });
  });
});
