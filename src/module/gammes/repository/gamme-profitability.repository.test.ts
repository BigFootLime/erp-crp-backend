import { describe, expect, it, vi } from "vitest";
import { readFrozenOfProfitabilityTx, repoGammeProfitability } from "./gamme-profitability.repository";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../../../config/database", () => ({ default: { connect } }));

const operation = {
  id: "op-10", phase: 10, type_operation: "MONTAGE", tp: 1, tf_unit: 0.25, qte: 1, coef: 1,
  taux_horaire: 2, taux_horaire_source: "CF", prix_vente_horaire: 9, devise: "EUR",
};
const directPurchase = {
  id: "mp-10", designation: "Barre débitée", type_achat: "MATIERE", quantite: 1, unite_prix: "U",
  longueur_mm: 50, quantite_pieces: 3, unit_price: 12, forfait_ht: null, minimum_facturation_ht: null,
};
const treatmentMinimum = {
  id: "ps-10", designation: "Traitement", type_achat: "TRAITEMENT", quantite: 1, unite_prix: "U",
  longueur_mm: null, quantite_pieces: null, unit_price: 0.5, forfait_ht: null, minimum_facturation_ht: 5,
};
const treatmentFlat = {
  ...treatmentMinimum, id: "ps-20", unit_price: null, forfait_ht: 1, minimum_facturation_ht: null,
};

function useGamme({ price = "8", ops = [operation], purchases = [directPurchase, treatmentMinimum, treatmentFlat] }: {
  price?: string | null;
  ops?: Array<Record<string, unknown>>;
  purchases?: Array<Record<string, unknown>>;
} = {}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("FROM public.gammes g")) {
      return { rows: [{ piece_id: "plate", version_id: "version", prix_unitaire: price, ensemble: false }] };
    }
    if (sql.includes("FROM public.pieces_techniques_operations")) return { rows: ops };
    if (sql.includes("FROM public.pieces_techniques_achats")) return { rows: purchases };
    return { rows: [] };
  });
  const release = vi.fn();
  connect.mockResolvedValue({ query, release });
  return { query, release };
}

describe("repoGammeProfitability economic quantity", () => {
  it("compte les deux bruts fournis sans les acheter et conserve le coût des autres lignes", async () => {
    useGamme({ purchases: [{ ...directPurchase, material_cost_basis: "CUSTOMER_SUPPLIED", unit_price: null }, treatmentMinimum] });
    const result = await repoGammeProfitability("gamme", 6);
    expect(result.purchases[0]).toMatchObject({ quantity: 2, cost: 0, material_cost_basis: "CUSTOMER_SUPPLIED" });
    expect(result.operation_cost).toBe(5);
    expect(result.purchase_cost).toBeGreaterThan(0);
    expect(result.global.cost).toBe(result.operation_cost + result.purchase_cost);
    expect(result.missing).toEqual([]);
  });

  it.each(["CHECK_VALUE", "CHECK_OWNERSHIP"])("ne publie pas de marge si le brut est ambigu (%s)", async basis => {
    useGamme({ purchases: [{ ...directPurchase, material_cost_basis: basis }] });
    const result = await repoGammeProfitability("gamme", 6);
    expect(result.purchases[0].cost).toBeNull();
    expect(result.global.profit).toBeNull();
    expect(result.missing.join(" ")).toMatch(/propriétaire|confié/);
  });

  it.each([
    ["MM", "1000.000", "1.000", "0.01", 6000, 60],
    ["M", "1000.000", "1", "10.00", 6, 60],
    ["MM", "1000.250", "4", "0.01", 2000.5, 20.01],
    ["U", "1000", "4", "10", 2, 20],
  ] as const)("prices six parts in %s with PostgreSQL numeric columns", async (unit, length, yieldPerBlank, price, need, cost) => {
    useGamme({ purchases: [{ ...directPurchase, unite_prix: unit, longueur_mm: length, quantite_pieces: yieldPerBlank, unit_price: price }] });
    const result = await repoGammeProfitability("gamme", 6);
    expect(result).toMatchObject({ purchase_cost: cost, purchases: [{ quantity: need, unit, cost }] });
  });

  it.each([null, "0", ""])("never prices an unspecified yield as millimetres (%s)", async yieldPerBlank => {
    useGamme({ purchases: [{ ...directPurchase, unite_prix: "MM", quantite_pieces: yieldPerBlank }] });
    const result = await repoGammeProfitability("gamme", 6);
    expect(result).toMatchObject({ purchases: [{ quantity: null, cost: null }], global: { profit: null } });
  });

  it("preserves the original response when the option is absent", async () => {
    const { query, release } = useGamme();
    const result = await repoGammeProfitability("gamme", 4);

    expect(result).not.toHaveProperty("economic_quantity");
    expect(result).toMatchObject({ quantity: 4, operation_cost: 4, purchase_cost: 30, global: { revenue: 32, cost: 34, profit: -2 } });
    expect(query).toHaveBeenCalledTimes(5);
    expect(query.mock.calls[0]).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"]);
    expect(query.mock.calls[4]).toEqual(["COMMIT"]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("finds the first profitable lot even when the next physical blank makes the margin negative again", async () => {
    const { query } = useGamme();
    const result = await repoGammeProfitability("gamme", 1, { economicFrom: 1 });
    expect(result.economic_quantity).toBe(3);
    expect(result.global.profit).toBe(-12.5);
    expect(query).toHaveBeenCalledTimes(5);

    const startsAtNextBlank = await repoGammeProfitability("gamme", 4, { economicFrom: 4 });
    expect(startsAtNextBlank.global.profit).toBe(-2);
    expect(startsAtNextBlank.economic_quantity).toBe(5);
    expect((await repoGammeProfitability("gamme", 3)).global.profit).toBe(2.5);
  });

  it("uses the same cent-rounded revenue and accepts a zero estimated margin", async () => {
    useGamme({ price: "0.004", purchases: [], ops: [{ ...operation, tf_unit: 0, taux_horaire: 0.01 }] });
    const result = await repoGammeProfitability("gamme", 1, { economicFrom: 1 });
    expect(result.global).toMatchObject({ revenue: 0, cost: 0.01, profit: -0.01 });
    expect(result.economic_quantity).toBe(2);
  });

  it("can jump to one million pieces and stops at that exact upper bound", async () => {
    useGamme({ price: "0.01", purchases: [], ops: [{ ...operation, tf_unit: 0, taux_horaire: 10_000 }] });
    expect((await repoGammeProfitability("gamme", 1, { economicFrom: 1 })).economic_quantity).toBe(1_000_000);
    expect((await repoGammeProfitability("gamme", 1, { economicFrom: 1_000_001 })).economic_quantity).toBeNull();
  });

  it.each([
    { name: "prix de vente manquant", price: null },
    { name: "taux de coût manquant", ops: [{ ...operation, taux_horaire_source: "ABSENT", taux_horaire: null }] },
    { name: "prix d’achat manquant", purchases: [{ ...directPurchase, unit_price: null }] },
  ])("renvoie null si le dossier ne donne pas de marge estimable ($name)", async (data) => {
    useGamme(data);
    const result = await repoGammeProfitability("gamme", 1, { economicFrom: 1 });
    expect(result.global.profit).toBeNull();
    expect(result.economic_quantity).toBeNull();
  });

  it("checks every candidate locally when old inputs can make the cost decrease", async () => {
    useGamme({ price: "1", purchases: [], ops: [{ ...operation, tp: 200, tf_unit: -100, taux_horaire: 1 }] });
    const result = await repoGammeProfitability("gamme", 1, { economicFrom: 1 });
    expect(result.global.cost).toBe(100);
    expect(result.economic_quantity).toBe(2);
  });
});

describe("frozen work order profitability", () => {
  const snapshot = {
    gamme: { id: "routing-frozen" },
    version: { manufacturing_mode: "SIMPLE" },
    operations: [operation],
    preparation_evidence: { purchases: [
      { ...directPurchase, pu_achat: 12 },
      { ...treatmentMinimum, pu_achat: 100, prix: 0.5 },
      { ...treatmentFlat },
    ] },
    achats: [{ ...directPurchase, pu_achat: 120 }],
  };
  function frozenTx(frozen: Record<string, unknown> | null, price: string | null = "8") {
    const query = vi.fn(async () => ({ rows: [{ piece_id: "plate", version_id: "frozen-version", prix_unitaire: price, ensemble: false, snapshot: frozen }] }));
    return { query };
  }

  it("uses frozen recorded time, whole blanks and negotiated minimum/flat prices through the same engine", async () => {
    const tx = frozenTx(snapshot);
    const result = await readFrozenOfProfitabilityTx(tx as never, 19, 4, { economicFrom: 4 });
    expect(result).toMatchObject({ gamme_id: "routing-frozen", quantity: 4, part_unit_price: 8,
      operation_cost: 4, purchase_cost: 30, global: { revenue: 32, cost: 34, profit: -2 }, economic_quantity: 5 });
    expect(tx.query).toHaveBeenCalledOnce();
    const [sql, params] = (tx.query.mock.calls as unknown[][])[0];
    expect(params).toEqual([19]);
    expect(sql).toEqual(expect.stringContaining("o.technical_snapshot AS snapshot"));
    expect(sql).not.toEqual(expect.stringMatching(/production_cost_center_rates|pieces_techniques_achats|pieces_techniques_operations/));
  });

  it("uses the up-to-date piece price while leaving the frozen purchases and operations intact", async () => {
    const result = await readFrozenOfProfitabilityTx(frozenTx(snapshot, "12") as never, 19, 4, { economicFrom: 4 });
    expect(result).toMatchObject({ part_unit_price: 12, purchase_cost: 30, operation_cost: 4, economic_quantity: 4,
      global: { revenue: 48, cost: 34, profit: 14 } });
  });

  it("estimates priced historic materials when the frozen whole-blank yield is sufficient", async () => {
    const { preparation_evidence: _prepared, ...historic } = snapshot;
    historic.achats = [{ ...directPurchase, pu_achat: 12 }];
    const result = await readFrozenOfProfitabilityTx(frozenTx(historic) as never, 19, 4, { economicFrom: 1 });
    expect(result).toMatchObject({ purchase_cost: 24, global: { cost: 28, profit: 4 }, economic_quantity: 2 });
  });

  it.each([
    { ...snapshot, operations: [{ ...operation, devise: "USD" }] },
    { ...snapshot, operations: [{ ...operation, tf_unit: null }] },
    { ...snapshot, operations: [{ ...operation, taux_horaire_source: "ABSENT" }] },
    { ...snapshot, preparation_evidence: undefined, achats: [{ ...directPurchase, pu_achat: 2, unite_prix: "MM", longueur_mm: null }] },
    { ...snapshot, preparation_evidence: undefined, achats: [{ id: "lost-forfait", type_achat: "TRAITEMENT", unite_prix: "U", quantite: 1, pu_achat: 2 }] },
    { ...snapshot, preparation_evidence: undefined, achats: undefined },
    { ...snapshot, version: { manufacturing_mode: "ASSEMBLY" } },
  ])("leaves the estimated margin unknown when only part of the frozen evidence is usable", async (frozen) => {
    const result = await readFrozenOfProfitabilityTx(frozenTx(frozen) as never, 19, 4, { economicFrom: 4 });
    expect(result).toMatchObject({ global: { cost: null, profit: null }, economic_quantity: null });
    expect(result!.missing.length).toBeGreaterThan(0);
  });

  it("treats a frozen empty purchase list as authoritative and a missing frozen dossier as unavailable", async () => {
    const tx = frozenTx({ ...snapshot, preparation_evidence: { purchases: [] } });
    expect(await readFrozenOfProfitabilityTx(tx as never, 19, 4)).toMatchObject({ purchase_cost: 0, global: { cost: 4, profit: 28 } });
    expect(await readFrozenOfProfitabilityTx(frozenTx(null) as never, 19, 4)).toBeNull();
  });
});
