import { beforeEach, describe, expect, it, vi } from "vitest";

const generation = vi.hoisted(() => ({
  loadApplicableTechnicalSnapshot: vi.fn(),
  loadFabricationGenerationTree: vi.fn(),
}));

vi.mock("../../production/domain/of-generation", () => generation);

import {
  computeCommandeSupplyPlanHash,
  createAssemblyPlanningLedger,
  planAssemblyRequirements,
} from "./assembly-planning";

const ids = {
  rootArticle: "11111111-1111-4111-8111-111111111111",
  rootPiece: "22222222-2222-4222-8222-222222222222",
  rootVersion: "33333333-3333-4333-8333-333333333333",
  childArticle: "44444444-4444-4444-8444-444444444444",
  childPiece: "55555555-5555-4555-8555-555555555555",
  childVersion: "66666666-6666-4666-8666-666666666666",
  bomLine: "77777777-7777-4777-8777-777777777777",
};

describe("planAssemblyRequirements", () => {
  beforeEach(() => {
    generation.loadApplicableTechnicalSnapshot.mockReset();
    generation.loadFabricationGenerationTree.mockReset();
  });

  it("keeps a SIMPLE finished article as a single production need", async () => {
    const tx = {
      query: vi.fn(async () => ({
        rows: [{
          id: ids.rootVersion,
          statut: "APPLICABLE",
          effective: true,
          manufacturing_mode: "SIMPLE",
          assembly_supply_strategy: "MAKE_TO_ORDER",
        }],
      })),
    };

    const plan = await planAssemblyRequirements(tx as never, {
      root_article_id: ids.rootArticle,
      root_piece_technique_id: ids.rootPiece,
      root_piece_technique_version_id: ids.rootVersion,
      quantity: 12,
      due_date: "2026-09-30",
    });

    expect(plan).toMatchObject({
      manufacturing_mode: "SIMPLE",
      technical_status: "READY",
      assembly_qty: 12,
      quantity_to_assemble: 12,
      components: [],
      planned_of_quantities_by_path: {},
    });
    expect(plan.supply_plan_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(generation.loadFabricationGenerationTree).not.toHaveBeenCalled();
  });

  it("uses OLD then NEW and creates a child OF only for the fabricated shortage", async () => {
    let old = 2;
    let recent = 3;
    generation.loadFabricationGenerationTree.mockResolvedValue([
      {
        key: ids.rootPiece,
        parent_key: null,
        bom_line_id: null,
        parent_piece_technique_id: null,
        piece_technique_id: ids.rootPiece,
        article_id: ids.rootArticle,
        code_piece: "PF-100",
        designation: "Article fini assemblé",
        version_number: 1,
        level: 0,
        ordre_affichage: 0,
        quantite_par_parent: 1,
        quantite_cumulee: 1,
      },
      {
        key: `${ids.rootPiece}/${ids.childPiece}`,
        parent_key: ids.rootPiece,
        bom_line_id: ids.bomLine,
        parent_piece_technique_id: ids.rootPiece,
        piece_technique_id: ids.childPiece,
        article_id: ids.childArticle,
        code_piece: "SF-200",
        designation: "Sous-ensemble fabriqué",
        version_number: 1,
        level: 1,
        ordre_affichage: 1,
        quantite_par_parent: 1,
        quantite_cumulee: 1,
      },
    ]);
    generation.loadApplicableTechnicalSnapshot.mockResolvedValue({ version_id: ids.childVersion });

    const tx = {
      query: vi.fn(async (sql: unknown) => {
        const text = String(sql);
        if (text.includes("FROM public.piece_technique_versions")) {
          return { rows: [{
            id: ids.rootVersion,
            statut: "APPLICABLE",
            effective: true,
            manufacturing_mode: "ASSEMBLY",
            assembly_supply_strategy: "MAKE_TO_ORDER",
          }] };
        }
        if (text.includes("FROM public.articles article") && text.includes("piece_technique_id = ANY")) {
          return { rows: [{
            piece_technique_id: ids.childPiece,
            article_id: ids.childArticle,
            article_code: "ART-SF-200",
            designation: "Sous-ensemble fabriqué",
          }] };
        }
        if (text.includes("FROM public.v_stock_availability_225")) {
          return { rows: [
            { article_id: ids.childArticle, piece_technique_version_id: ids.childVersion, stock_scope: "OLD", qty_available: old },
            { article_id: ids.childArticle, piece_technique_version_id: ids.childVersion, stock_scope: "NEW", qty_available: recent },
          ] };
        }
        if (text.includes("FROM public.pieces_techniques_nomenclature line")) return { rows: [] };
        return { rows: [] };
      }),
    };

    const plan = await planAssemblyRequirements(tx as never, {
      root_article_id: ids.rootArticle,
      root_piece_technique_id: ids.rootPiece,
      root_piece_technique_version_id: ids.rootVersion,
      quantity: 10,
      due_date: "2026-09-30",
    });

    expect(plan.components).toEqual([
      expect.objectContaining({
        kind: "FABRICATED",
        article_id: ids.childArticle,
        old_used_qty: 2,
        new_used_qty: 3,
        shortage_qty: 5,
        action: "CREATE_CHILD_OF",
      }),
    ]);
    expect(plan.planned_of_quantities_by_path).toEqual({
      [ids.rootPiece]: 10,
      [`${ids.rootPiece}/${ids.childPiece}`]: 5,
    });

    const again = () => planAssemblyRequirements(tx as never, {
      root_article_id: ids.rootArticle, root_piece_technique_id: ids.rootPiece,
      root_piece_technique_version_id: ids.rootVersion, quantity: 10, due_date: "2026-09-30",
    });
    recent = 8;
    const covered = await again();
    expect(covered.supply_plan_hash).not.toBe(plan.supply_plan_hash);
    recent = 80;
    const surplus = await again();
    expect(surplus.components[0]).toMatchObject({ new_available_qty: 80, new_used_qty: 8 });
    expect(surplus.supply_plan_hash).toBe(covered.supply_plan_hash);
    old = 3;
    expect((await again()).supply_plan_hash).not.toBe(covered.supply_plan_hash);
  });

  it("shares internal-contract capacity across order lines and plans only the uncovered remainder", async () => {
    generation.loadFabricationGenerationTree.mockResolvedValue([
      {
        key: ids.rootPiece,
        parent_key: null,
        bom_line_id: null,
        parent_piece_technique_id: null,
        piece_technique_id: ids.rootPiece,
        article_id: ids.rootArticle,
        code_piece: "PF-100",
        designation: "Article fini assemblÃ©",
        version_number: 1,
        level: 0,
        ordre_affichage: 0,
        quantite_par_parent: 1,
        quantite_cumulee: 1,
      },
    ]);
    const tx = {
      query: vi.fn(async (sql: unknown) => {
        const text = String(sql);
        if (text.includes("FROM public.piece_technique_versions")) {
          return { rows: [{
            id: ids.rootVersion,
            statut: "APPLICABLE",
            effective: true,
            manufacturing_mode: "ASSEMBLY",
            assembly_supply_strategy: "INTERNAL_CONTRACT",
          }] };
        }
        if (text.includes("FROM public.ordres_fabrication fabrication")) {
          return { rows: [{
            of_id: 70,
            of_numero: "OF-2026-000070",
            available_date: "2026-09-20",
            remaining_qty: 6,
          }] };
        }
        return { rows: [] };
      }),
    };
    const ledger = createAssemblyPlanningLedger();

    const first = await planAssemblyRequirements(tx as never, {
      root_article_id: ids.rootArticle,
      root_piece_technique_id: ids.rootPiece,
      root_piece_technique_version_id: ids.rootVersion,
      quantity: 4,
      due_date: "2026-09-30",
      ledger,
    });
    const second = await planAssemblyRequirements(tx as never, {
      root_article_id: ids.rootArticle,
      root_piece_technique_id: ids.rootPiece,
      root_piece_technique_version_id: ids.rootVersion,
      quantity: 5,
      due_date: "2026-09-30",
      ledger,
    });

    expect(first.contract_allocations).toEqual([
      expect.objectContaining({ of_id: 70, quantity: 4 }),
    ]);
    expect(first.quantity_to_assemble).toBe(0);
    expect(first.planned_of_quantities_by_path).toEqual({});
    expect(second.contract_allocations).toEqual([
      expect.objectContaining({ of_id: 70, quantity: 2 }),
    ]);
    expect(second.contract_covered_qty).toBe(2);
    expect(second.quantity_to_assemble).toBe(3);
    expect(second.planned_of_quantities_by_path).toEqual({ [ids.rootPiece]: 3 });
    expect(second.warnings).toContain("INTERNAL_CONTRACT_REMAINDER_REQUIRED");
  });
});

describe("computeCommandeSupplyPlanHash", () => {
  const line = {
    commande_ligne_id: 10, article_id: ids.rootArticle, piece_technique_id: ids.rootPiece,
    piece_technique_version_id: ids.rootVersion, requested_qty: 5, old_used_qty: 2,
    new_used_qty: 1, shortage_qty: 2, assembly_plan: null,
  };
  it("binds the launch request to the exact per-line supply analysis", () => {
    const first = computeCommandeSupplyPlanHash([line]);
    const replay = computeCommandeSupplyPlanHash([{ ...line }]);
    const changed = computeCommandeSupplyPlanHash([{ ...line, commande_ligne_id: 11 }]);

    expect(first).toBe(replay);
    expect(first).not.toBe(changed);
  });

  it.each([
    { requested_qty: 6 }, { old_used_qty: 3 }, { new_used_qty: 2 }, { shortage_qty: 1 },
    { article_id: ids.childArticle }, { piece_technique_id: ids.childPiece },
    { piece_technique_version_id: ids.childVersion }, { piece_technique_version_id: null },
    { old_used_qty: 1, new_used_qty: 2 }, { new_used_qty: 3, shortage_qty: 0 },
  ])("detects changes even without an assembly plan %j", (change) => {
    expect(computeCommandeSupplyPlanHash([{ ...line, ...change }])).not.toBe(computeCommandeSupplyPlanHash([line]));
  });

  it("binds each allocation to its own line without hashing unused availability", () => {
    const second = { ...line, commande_ligne_id: 11, old_used_qty: 0, shortage_qty: 4 };
    const expected = computeCommandeSupplyPlanHash([line, second]);
    const extra = { ...line, old_available_qty: 90, new_available_qty: 60, available_qty: 150 };
    expect(computeCommandeSupplyPlanHash([extra, second])).toBe(expected);
    expect(computeCommandeSupplyPlanHash([second, line])).not.toBe(expected);
    expect(computeCommandeSupplyPlanHash([{ ...second, commande_ligne_id: 10 }, { ...line, commande_ligne_id: 11 }])).not.toBe(expected);
  });
});
