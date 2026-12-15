import { beforeEach, describe, expect, it, vi } from "vitest";
import { repoAnalyzeCommandeStock } from "./commande-client.repository";

const mocks = vi.hoisted(() => ({ query: vi.fn(), audit: vi.fn() }));
vi.mock("../../../config/database", () => ({
  default: { connect: async () => ({ query: mocks.query }) },
}));
vi.mock("../../../shared/realtime/realtime-outbox-transaction", () => ({
  withRealtimeOutboxTransaction: (client: unknown, run: (c: unknown) => unknown) => run(client),
}));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({ repoInsertAuditLog: mocks.audit }));

const audit = {
  user_id: 7, user_role: "Administrateur Systeme et Reseau", ip: null, user_agent: null, device_type: null,
  os: null, browser: null, path: "/commandes/33/analyze-stock", page_key: "commandes", client_session_id: null,
};
const store = "712362ab-d931-4020-80f7-6567b7f9db56";

function setup(magasin: string | null, emplacement: string | null) {
  mocks.query.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.includes("FROM commande_client") && sql.includes("FOR UPDATE")) {
      return { rows: [{ id: 33, order_type: "INTERNE", fulfilment_mode: null,
        dest_stock_magasin_id: magasin, dest_stock_emplacement_id: emplacement }] };
    }
    if (sql.includes("FROM public.emplacements")) {
      expect(args).toEqual([store, 12]);
      return { rows: [{ location_id: "mapped" }] };
    }
    if (sql.includes("cl.delai_client::text AS delivery_due_date")) {
      return { rows: [5, 7].map((qty_ordered, i) => ({ commande_ligne_id: i + 1, qty_ordered, article_id: null, code_piece: i ? "CLI" : "CRP" })) };
    }
    if (sql.includes("INSERT INTO public.commande_client_event_log")) {
      expect(args.slice(0, 2)).toEqual([33, "STOCK_ANALYZED"]);
      return { rows: [{ id: "1" }] };
    }
    throw new Error("Lecture ou écriture non prévue pendant l’analyse interne");
  });
}

describe("INT-09 • Analyse d’une commande interne", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it("sans emplacement hérité, laisse la destination au dossier de chaque OF", async () => {
    setup(null, null);
    const result = await repoAnalyzeCommandeStock("33", audit);
    expect(result).toMatchObject({
      location_id: null, suggested_scenario: "INTERNE_OF", needs_confirmation: false,
      suggested_decision: null, assembly_feature_enabled: false,
      lines: [5,7].map(n => ({ requested_qty: n, proposed_production_qty: n, available_used_qty: 0 })),
    });
    expect(mocks.query).toHaveBeenCalledTimes(3);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });
  it("préserve le contrôle d’un emplacement explicite", async () => {
    setup(store, "12");
    expect(await repoAnalyzeCommandeStock("33", audit)).toMatchObject({ location_id: "mapped" });
  });
  it.each([[store,null],[null,"12"],[store,"incorrect"],[store,"0"]])("refuse la destination incomplète %s / %s", async (magasin, emplacement) => {
    setup(magasin, emplacement);
    await expect(repoAnalyzeCommandeStock("33", audit)).rejects.toMatchObject({
      code: "DEST_STOCK_LOCATION_REQUIRED", message: expect.stringContaining("emplacement"),
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
