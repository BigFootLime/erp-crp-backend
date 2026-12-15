import { beforeEach, describe, expect, it, vi } from "vitest";
import { repoGenerateAffairesFromOrderTx } from "./commande-client.repository";
import { generateAffairesV3Schema } from "../validators/commande-client.validators";

vi.mock("../../../config/database", () => ({ default: {} }));
vi.mock("./order-client-eligibility.repository", () => ({ assertNewOrderClientTx: vi.fn() }));
vi.mock("../../../shared/codes/code-generator.service", () => ({ generateAffaireCode: () => "AFF-S04" }));
vi.mock("../../../shared/authoritative-documents/authoritative-document.service", () => ({ queueCreationPdfArchive: vi.fn() }));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({ repoInsertAuditLog: vi.fn() }));
vi.mock("../../production/domain/of-creation-pdf", () => ({ queueRootOfCreationPdf: vi.fn() }));
const orders = vi.hoisted(() => ({
  createIncompleteDraftOrdreFabrication: vi.fn(),
  createRecursiveOrdresFabrication: vi.fn(),
}));
vi.mock("../../production/domain/of-generation", () => orders);

const audit = {
  user_id: 7, user_role: "Administrateur Systeme et Reseau", ip: null, user_agent: null, device_type: null,
  os: null, browser: null, path: "/commandes/35/generate-affaires", page_key: "commandes", client_session_id: null,
};
const articles = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const due = ["2027-03-19", "2027-03-26", "2027-04-02"];
const lines = [7, 11, 10].map((qty_ordered, index) => ({
  commande_ligne_id: 78 + index, qty_ordered, delivery_due_date: due[index],
  article_id: articles[index % 2], piece_technique_id: "PT-" + index, code_piece: index === 1 ? "B" : "A",
  piece_technique_version_status: index === 2 ? "APPLICABLE" : null, piece_technique_version_effective: index === 2,
}));

// Exercise the real allocation, reservation, OF routing and replay paths against a transaction double.
function fixture(available = [17, 11], internal = false) {
  let seq = 56;
  const mappings: Array<{ affaire_id: number; role: string | null; is_principal: boolean; delivery_readiness_state: string }> = [];
  const allocations: Array<{
    id: number; commande_ligne_id: number; livraison_affaire_id: number; qty_ordered: number;
    qty_reserved: number; qty_to_produce: number; allocation_mode: string;
  }> = [];
  const reservations: Array<{ id: string; line: number; affair: number; qty: number; allocation: number }> = [];
  const events: Array<Record<string, unknown>> = [];
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    const rows = (...values: unknown[]) => ({ rows: values, rowCount: values.length });
    if (sql.includes("FROM commande_client") && sql.includes("creation_flow_version")) {
      return rows({ client_id: "002", order_type: internal ? "INTERNE" : "FERME", creation_flow_version: 2,
        numero: "CMD-S04", updated_at: "2026-12-15T08:00:00Z", ar_sent_at: null });
    }
    if (sql.includes("SELECT id::int AS id, numero, client_id, order_type") || sql.includes("st.nouveau_statut AS raw_statut")) {
      return rows({ id: 35, numero: "CMD-S04", client_id: "002", order_type: internal ? "INTERNE" : "FERME",
        raw_statut: internal ? "ATTENTE_TECHNIQUE" : "AR_PRET" });
    }
    if (internal && sql.includes("SELECT nouveau_statut") && sql.includes("FROM commande_historique")) {
      return rows({ nouveau_statut: "ATTENTE_TECHNIQUE" });
    }
    if (sql.includes("INSERT INTO commande_historique")) return rows({ id: "1" });
    if (sql.includes("FROM pg_attribute")) return rows({ ok: 1 });
    if (sql.includes("FROM commande_to_affaire cta")) return rows(...mappings.slice().reverse());
    if (sql.includes("nextval('public.affaire_id_seq')")) return rows({ id: String(++seq) });
    if (sql.includes("INSERT INTO commande_to_affaire")) {
      mappings.push({ affaire_id: Number(args[1]), role: args[3] as string | null, is_principal: !args[3], delivery_readiness_state: "WAITING_STOCK" });
    }
    if (sql.includes("UPDATE public.affaire") && sql.includes("delivery_readiness_state")) {
      mappings.find(item => item.affaire_id === args[0])!.delivery_readiness_state = String(args[1]);
    }
    if (sql.includes("FROM public.affaire a") && sql.includes("FOR UPDATE OF a")) {
      return rows({ id: String(args[0]), reference: "AFF-" + args[0], updated_at: "2026-12-15T08:00:00Z", statut: "OUVERTE" });
    }
    if (sql.includes("cl.delai_client::text AS delivery_due_date")) return rows(...lines);
    if (sql.includes("FROM public.v_stock_availability_225 availability")) {
      return rows(...available.map((qty_available, i) => ({
        article_id: articles[i], stock_scope: "OLD", stock_level_id: "level-" + i, stock_batch_id: null,
        location_id: "location-" + i, lot_id: "lot-" + i, magasin_id: "magasin", emplacement_id: 1, qty_available,
      })).filter(row => row.qty_available > 0));
    }
    if (sql.includes("INSERT INTO public.commande_ligne_affaire_allocation")) {
      allocations.push({ id: 101 + allocations.length, commande_ligne_id: Number(args[1]), livraison_affaire_id: Number(args[2]),
        qty_ordered: Number(args[5]), qty_reserved: Number(args[7]), qty_to_produce: Number(args[8]), allocation_mode: String(args[9]) });
    }
    if (sql.includes("a.livraison_affaire_id::int AS affaire_id")) {
      return rows(...allocations.map(row => ({ ...row, affaire_id: row.livraison_affaire_id, due_date: due[row.commande_ligne_id - 78] })));
    }
    if (sql.includes("FROM public.commande_ligne_affaire_allocation") && sql.includes("FOR UPDATE")) {
      return rows(...allocations.filter(row => (args[1] as number[]).includes(row.livraison_affaire_id)));
    }
    if (sql.includes("FROM public.lots")) return rows({ lot_status: "LIBERE", source_scope: "OLD" });
    if (sql.includes("FROM public.stock_levels") && sql.includes("FOR UPDATE")) {
      const i = args[0] === "level-0" ? 0 : 1;
      const used = reservations.filter(row => (row.line - 78) % 2 === i).reduce((sum, row) => sum + row.qty, 0);
      return rows({ qty_total: available[i], qty_reserved: used, qty_depreciated: 0 });
    }
    if (sql.includes("INSERT INTO public.stock_reservations")) {
      const id = "reservation-" + (reservations.length + 1);
      reservations.push({ id, line: Number(args[3]), affair: Number(args[4]), qty: Number(args[2]), allocation: Number(args[7]) });
      return rows({ id });
    }
    if (sql.includes("SELECT reservation.id::text AS id")) return rows(...reservations);
    if (sql.includes("INSERT INTO public.commande_client_event_log")) events.push(JSON.parse(String(args[3])));
    return rows();
  });
  const launch = async (body: Record<string, unknown>) => {
    const parsed = generateAffairesV3Schema.parse({ params: { id: "35" }, body });
    return repoGenerateAffairesFromOrderTx({ query } as never, "35", parsed.body, audit);
  };
  return { launch, mappings, allocations, reservations, events, query };
}

beforeEach(() => {
  vi.clearAllMocks();
  const of = (line: number) => ({ id: line + 100, root_of_id: line + 100, parent_of_id: null,
    commande_ligne_id: line, generation_level: 0, operations_count: 1 });
  orders.createIncompleteDraftOrdreFabrication.mockImplementation(async (_tx, params) => of(params.commande_ligne_id));
  orders.createRecursiveOrdresFabrication.mockImplementation(async (_tx, params) => ({ ofs: [of(params.commande_ligne_id)], warnings: [] }));
});

describe("CMD-08 – lancement et relecture des affaires", () => {
  it("affecte les trois lignes S04 à trois affaires et réserve deux fois sur le même lot sans le dépasser", async () => {
    const tx = fixture();
    const result = await tx.launch({ decision: null, livraison_count: 3, lines: [] });
    expect(result).toMatchObject({ principal_affaire_id: 57, livraison_affaire_ids: [58, 59, 60], of_ids: [], workflow_status: "AR_PRET" });
    expect(result?.delivery_tranches).toEqual(lines.map((line, i) => ({
      affaire_id: 58 + i, parent_affaire_id: 57, readiness_state: "READY_FOR_BL", due_date: due[i],
      commande_ligne_ids: [line.commande_ligne_id], quantity: line.qty_ordered,
    })));
    expect(tx.reservations).toEqual(lines.map((line, i) => ({
      id: "reservation-" + (i + 1), line: line.commande_ligne_id, affair: 58 + i, qty: line.qty_ordered, allocation: 101 + i,
    })));
    expect(tx.events).toContainEqual(expect.objectContaining({ delivery_grouping: "BY_DATE", delivery_tranches: result?.delivery_tranches }));
    expect(tx.query.mock.calls.filter(([sql]) => sql.includes("capture_initial_delivery_promises"))).toHaveLength(1);
    expect(tx.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO public.bon_livraison"))).toBe(false);
  });

  it.each([undefined, "BY_DATE"] as const)("réserve chaque part à sa date avec décision nulle (regroupement %s)", async grouping => {
    const tx = fixture([3, 11]);
    const result = await tx.launch({ decision: null, ...(grouping ? { delivery_grouping: grouping } : {}), livraison_count: 3 });
    expect(result).toMatchObject({
      automatic_stock_production_split: false, requires_confirmation: false,
      livraison_affaire_ids: [58, 59, 60], of_ids: [178, 180],
      delivery_tranches: [
        { affaire_id: 58, readiness_state: "WAITING_TECHNICAL", quantity: 7 },
        { affaire_id: 59, readiness_state: "READY_FOR_BL", quantity: 11 },
        { affaire_id: 60, readiness_state: "WAITING_STOCK", quantity: 10 },
      ],
    });
    expect(tx.allocations.map(a => [a.commande_ligne_id, a.livraison_affaire_id, a.qty_ordered, a.qty_reserved, a.qty_to_produce]))
      .toEqual([[78, 58, 7, 3, 4], [79, 59, 11, 11, 0], [80, 60, 10, 0, 10]]);
    expect(tx.reservations.map(r => [r.line, r.affair, r.qty])).toEqual([[78, 58, 3], [79, 59, 11]]);
    expect(tx.events).toContainEqual(expect.objectContaining({ decision: null, delivery_grouping: "BY_DATE" }));
    expect(orders.createIncompleteDraftOrdreFabrication.mock.calls[0][1])
      .toMatchObject({ commande_ligne_id: 78, livraison_affaire_id: 58, qty_to_produce: 4 });
    expect(orders.createRecursiveOrdresFabrication.mock.calls[0][1])
      .toMatchObject({ commande_ligne_id: 80, livraison_affaire_id: 60, qty_to_produce: 10 });
  });

  it("préserve les deux tranches disponibles puis reliquat même avec plusieurs dates et le même article", async () => {
    const tx = fixture([3, 11]);
    const result = await tx.launch({ decision: "SHIP_AVAILABLE_NOW", delivery_grouping: "BY_DATE", livraison_count: 3 });
    expect(result).toMatchObject({
      automatic_stock_production_split: true, production_livraison_affaire_id: 59, livraison_affaire_ids: [58, 59],
      delivery_tranches: [
        { commande_ligne_ids: [78, 79], readiness_state: "READY_FOR_BL", due_date: null, quantity: 14 },
        { commande_ligne_ids: [78, 80], readiness_state: "WAITING_TECHNICAL", due_date: null, quantity: 14 },
      ],
    });
    expect(tx.reservations.map(r => [r.line, r.affair, r.allocation])).toEqual([[78, 58, 101], [79, 58, 102]]);
    expect(orders.createIncompleteDraftOrdreFabrication.mock.calls[0][1].livraison_affaire_id).toBe(59);
    expect(orders.createRecursiveOrdresFabrication.mock.calls[0][1].livraison_affaire_id).toBe(59);
    const replay = await tx.launch({ livraison_count: 10 });
    expect(replay).toMatchObject({ idempotent_replay: true, automatic_stock_production_split: true,
      production_livraison_affaire_id: 59, delivery_tranches: result?.delivery_tranches });
    expect(tx.allocations).toHaveLength(4);
    expect(tx.reservations).toHaveLength(2);
    expect(orders.createRecursiveOrdresFabrication).toHaveBeenCalledTimes(1);
  });

  it.each([{ delivery_grouping: "TOGETHER" }, { decision: "SHIP_ALL_TOGETHER" }])(
    "réunit les dates sur demande et ne crée aucune affaire supplémentaire au rejeu (%j)", async body => {
      const tx = fixture();
      const first = await tx.launch({ ...body, livraison_count: 3 });
      expect(first?.delivery_tranches).toMatchObject([{ affaire_id: 58, quantity: 28, due_date: null, commande_ligne_ids: [78, 79, 80] }]);
      expect(tx.reservations.map(r => r.affair)).toEqual([58, 58, 58]);
      const replay = await tx.launch({ delivery_grouping: "BY_DATE", livraison_count: 3 });
      expect(replay).toMatchObject({ idempotent_replay: true, livraison_affaire_ids: [58],
        delivery_tranches: first?.delivery_tranches, reservations_created: first?.reservations_created });
      expect(tx.mappings).toHaveLength(2);
      expect(tx.events).toHaveLength(1);
      expect(tx.allocations).toHaveLength(3);
      expect(tx.reservations).toHaveLength(3);
    },
  );

  it("un client historique sans consigne couvre chaque manque sans créer de départ de stock supplémentaire", async () => {
    const tx = fixture([3, 11]);
    const result = await tx.launch({});
    expect(result).toMatchObject({ livraison_affaire_ids: [58, 59, 60], automatic_stock_production_split: false, of_ids: [178, 180] });
    expect(tx.reservations.map(r => r.qty)).toEqual([3, 11]);
    expect(tx.events).toContainEqual(expect.objectContaining({ decision: null, delivery_grouping: "BY_DATE" }));
  });

  it("identifie la première affaire réellement servie depuis le stock dans l'historique", async () => {
    const tx = fixture([0, 11]);
    await tx.launch({ decision: null, delivery_grouping: "BY_DATE" });
    expect(tx.events).toContainEqual(expect.objectContaining({ stock_livraison_affaire_id: 59, production_livraison_affaire_id: 58 }));
    expect(tx.reservations).toMatchObject([{ line: 79, affair: 59, qty: 11 }]);
  });

  it("relit une répartition historique sans affaire principale et sans réaffecter les lignes sur les anciennes affaires vides", async () => {
    const tx = fixture();
    for (const id of [58, 59, 60]) {
      tx.mappings.push({ affaire_id: id, is_principal: false, role: "LIVRAISON", delivery_readiness_state: "READY_FOR_BL" });
    }
    for (const line of lines) {
      tx.allocations.push({ id: 100 + line.commande_ligne_id, commande_ligne_id: line.commande_ligne_id, livraison_affaire_id: 58,
        qty_ordered: line.qty_ordered, qty_reserved: line.qty_ordered, qty_to_produce: 0, allocation_mode: "AUTO_STOCK" });
    }
    const result = await tx.launch({ livraison_count: 7, delivery_grouping: "BY_DATE" });
    expect(result).toMatchObject({ idempotent_replay: true, principal_affaire_id: null, livraison_affaire_ids: [58, 59, 60],
      delivery_tranches: [
        { affaire_id: 58, quantity: 28, commande_ligne_ids: [78, 79, 80], due_date: null },
        { affaire_id: 59, quantity: 0, commande_ligne_ids: [] },
        { affaire_id: 60, quantity: 0, commande_ligne_ids: [] },
      ] });
    expect(tx.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false);
  });

  it("ne crée aucune affectation sur une commande interne", async () => {
    const tx = fixture([17, 11], true);
    const result = await tx.launch({ delivery_grouping: "BY_DATE", livraison_count: 3 });
    expect(result).toMatchObject({ generation_mode: "INTERNAL_ORDER", livraison_affaire_ids: [], delivery_tranches: [], of_ids: [178, 179, 180] });
    expect(tx.mappings).toHaveLength(0);
    expect(tx.allocations).toHaveLength(0);
    expect(tx.reservations).toHaveLength(0);
    expect(orders.createIncompleteDraftOrdreFabrication.mock.calls.map(([, p]) => [p.livraison_affaire_id, p.qty_to_produce]))
      .toEqual([[null, 7], [null, 11]]);
    expect(orders.createRecursiveOrdresFabrication.mock.calls[0][1].livraison_affaire_id).toBeNull();
  });
});
