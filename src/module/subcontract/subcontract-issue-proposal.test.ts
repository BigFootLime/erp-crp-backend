import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../utils/httpError";
import type { OperationInputEvidence } from "../production/repository/operation-readiness.repository";
import { resolveIssueOrigin, type IssueEvidence, type IssueUsage } from "./subcontract-issue-proposal";
import { readIssueProposalTx } from "./subcontract-issue-proposal.repository";

const ready = vi.hoisted(() => ({ read: vi.fn(), check: vi.fn() }));
vi.mock("../production/repository/operation-readiness.repository", () => ({
  readOperationReadinessTx: ready.read, assertMaterialOperationStartTx: ready.check, usesOperationReadiness: async () => true,
}));

const pack = { id: "p", of_operation_id: "ext", supplier_order_line_id: "line", qty_planned: "5", unit: "U", status: "SENT" };
const op = { id: "ext", phase: 30, label: "Pliage", canStart: true, availableQuantity: 5, processedQuantity: 0, blockers: [] };
const debit = (lotId: string, good = 5) => ({ operationId: "cut", good, sources: [{ lotId, yieldGood: good }] });
const used = (qty: number, lot_id = "mp", package_qty = qty, material_origin_id: string | null = "mp"): IssueUsage =>
  ({ lot_id, qty, package_qty, material_origin_id });
function fixture() {
  const stage = (id: string, kind: string, phase: number) => ({ id, kind, phase, label: kind, conversion: null, status: "DONE" });
  const route = [stage("cut", "DECOUPE", 10), stage("mill", "FRAISAGE", 20), stage("ext", "SOUS_TRAITANCE", 30)];
  const data = {
    upstream: [{ id: "mill", good: 5, transferred: 0, done: true, label: "Fraisage" }],
    route, operations: route, dependencies: [
      { predecessor: "cut", successor: "mill", good: 5 }, { predecessor: "mill", successor: "ext", good: 5 },
    ],
    external: [], transfers: [], supplierTransfers: [],
    material: { originPolicy: { usedOrigins: ["mp"], originsByLot: { mp: ["mp"] } }, needs: [{}],
      previousNeeds: [], retainedNeeds: [], debits: [debit("mp")] },
    // This must never reach the DTO or be used as evidence.
    inventory: [{ lot: "foreign", available: 500, price: "SECRET_PRICE" }],
  } as unknown as IssueEvidence;
  const context = { operation_status: "RUNNING", attached: true, material_origin_id: "mp" as string | null, supplier_material: false, line_qty: 5,
    of_id: 71, of_number: "OF-71", phase: 30, label: "Pliage", type: "SOUS_TRAITANCE", statut_ligne: "ACTIVE", order_status: "ENVOYEE" };
  const operation = { ...op, blockers: [] as { message: string }[] };
  const rows: IssueUsage[] = [];
  const statuses = new Map<string, string>();
  const rootRows = [{ id: "r", root: "mp" }];
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes("AS of_number")) return { rows: [context] };
    if (sql.includes("FROM public.stock_reservations")) return { rows: [] };
    if (sql.includes("AS package_qty")) {
      expect(sql).toContain("e.event_type='ISSUE'");
      expect(values).toEqual(["ext", "p"]);
      return { rows };
    }
    if (sql.includes("AS root")) { expect(values[1]).toBe(71); return { rows: rootRows }; }
    if (sql.includes("WITH RECURSIVE ancestry")) {
      expect(values[1]).toBe(context.material_origin_id);
      const ids = values[0] as string[];
      expect(ids).not.toContain("foreign");
      return { rows: ids.map(id => ({ id, code: id.toUpperCase(), status: statuses.get(id) ?? "LIBERE" })) };
    }
    throw new Error(sql);
  });
  const observe = (observer: OperationInputEvidence) => { expect(observer.operationId).toBe("ext"); observer.observe(data); };
  ready.read.mockImplementation(async (...args) => { observe(args.at(-1)); return { operations: [operation] }; });
  ready.check.mockImplementation(async (...args) => { observe(args.at(-1)); return { operation }; });
  const read = (writing = false) => readIssueProposalTx({ query } as unknown as PoolClient, pack, writing, true);
  return { data, context, operation, rows, statuses, rootRows, query, read };
}

function withTreatment(f: ReturnType<typeof fixture>) {
  f.data.route[0].kind = "SOUS_TRAITANCE";
  f.data.external = [{ ofId: 71, operationId: "cut",
    returns: [{ id: "r", lotId: "tr", operationId: "cut", released: 4 }] }] as IssueEvidence["external"];
  f.data.transfers = [{ operation_id: "cut", successor_operation_id: "mill", subcontract_origin_id: "r", effective: 3 }] as IssueEvidence["transfers"];
}

beforeEach(() => { vi.resetAllMocks(); });
describe("départ de la phase de gamme", () => {
  it("propose 3 après un envoi de 2 sur 5 avec une pièce de retour, sans recréditer le retour", async () => {
    const f = fixture();
    f.operation.availableQuantity = 4;
    f.operation.processedQuantity = 1;
    f.rows.push(used(2));
    const p = await f.read();
    expect(p).toEqual({ of_id: 71, of_number: "OF-71", phase: 30, label: "Pliage", operation_id: "ext", unit: "U",
      predecessors: [{ id: "mill", phase: 20, label: "FRAISAGE" }],
      source_kind: "MATERIAL", validated_qty: 5, issued_qty: 2, remaining_qty: 3, available_qty: 3, suggested_qty: 3,
      origins: [{ lot_id: "mp", lot_code: "MP", available_qty: 3, kind: "MATERIAL", phase: 10, label: "DECOUPE" }], blocker: null });
    expect(JSON.stringify(p)).not.toContain("SECRET_PRICE");
    expect(resolveIssueOrigin(p, undefined, 1)).toBe("mp");
    expect(() => resolveIssueOrigin(p, "foreign", 1)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_WRONG_MATERIAL_ORIGIN" }));
    expect(() => resolveIssueOrigin(p, "mp", 4)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_OVER_ISSUE" }));
    expect(ready.check).not.toHaveBeenCalled();
  });
  it("déduit seulement les bons après rebut puis tous les départs, dont les autres dossiers", async () => {
    const f = fixture();
    f.rows.push(used(2, "mp", 0), used(1));
    f.data.upstream[0].good = 4;
    const p = await f.read(true);
    expect(p).toMatchObject({ validated_qty: 4, issued_qty: 3, remaining_qty: 4, suggested_qty: 1 });
    expect(() => resolveIssueOrigin(p, "mp", 2)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_PREDECESSOR_QUANTITY" }));
    expect(ready.check).toHaveBeenCalledOnce();
    expect(ready.read).not.toHaveBeenCalled();
  });
  it("ne crédite pas de nouveau les retours isolés et préserve le plafond de la ligne", async () => {
    const f = fixture();
    f.context.line_qty = 3;
    f.rows.push(used(2));
    expect((await f.read()).suggested_qty).toBe(1);
    f.rows.push(used(1));
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_OVER_ISSUE");
  });
  it("conserve les 100 conformes validées en amont et le plafond d’une pièce sur le bon", async () => {
    const f = fixture();
    f.operation.availableQuantity = 100;
    f.data.upstream[0].good = 100;
    f.data.material.debits = [debit("mp", 100)];
    f.context.line_qty = 1;
    expect(await f.read()).toMatchObject({ validated_qty: 100, remaining_qty: 1, suggested_qty: 1 });
  });
  it("utilise le rendement validé des bruts et plafonne aux bonnes pièces", async () => {
    const f = fixture();
    f.data.material.debits = [debit("mp", 2)];
    f.data.route[1].conversion = { input: 1, output: 3 };
    expect((await f.read()).suggested_qty).toBe(5);
  });
  it("ne confond pas encours sans matière et matière requise non débitée", async () => {
    const f = fixture();
    f.data.material.debits = [];
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_ORIGIN_UNPROVEN");
    f.context.material_origin_id = null;
    f.data.material.needs = [];
    f.data.material.originPolicy.usedOrigins = [];
    const wip = await f.read();
    expect(wip).toMatchObject({ source_kind: "WIP", available_qty: 5, suggested_qty: 5, origins: [], blocker: null });
    expect(resolveIssueOrigin(wip, undefined, 2)).toBeNull();
    expect(() => resolveIssueOrigin(wip, "mp", 2)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_WRONG_MATERIAL_ORIGIN" }));
    f.rows.push({ lot_id: null, material_origin_id: null, qty: 2, package_qty: 2, wip_predecessor_id: "mill" });
    expect(await f.read(true)).toMatchObject({ source_kind: "WIP", suggested_qty: 3 });
    f.rows[0].wip_predecessor_id = "other";
    expect((await f.read(true)).blocker?.code).toBe("SUBCONTRACT_WIP_PREDECESSOR");
  });
  it("ne réutilise ni débit corrigé ni branche extérieure à l’OF", async () => {
    const f = fixture();
    f.data.material.debits = [{ ...debit("mp"), correctedBy: "fix" }, { ...debit("mp"), compensatesId: "old" }];
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_ORIGIN_UNPROVEN");
    f.data.dependencies.push({ predecessor: "other-of", successor: "ext", good: 4 });
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_ROUTE_INVALID");
  });
  it("oblige à distinguer deux provenances, y compris si l’une est en quantité insuffisante", async () => {
    const f = fixture();
    f.context.material_origin_id = null;
    f.data.material.debits = [debit("mp", 2), debit("mp2", 3)];
    f.data.material.originPolicy.usedOrigins.push("mp2");
    f.data.material.originPolicy.originsByLot.mp2 = ["mp2"];
    const p = await f.read();
    expect(p).toMatchObject({ available_qty: 5, suggested_qty: 0 });
    expect(p.origins.map(o => o.available_qty)).toEqual([2, 3]);
    expect(() => resolveIssueOrigin(p, undefined, 1)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_ORIGIN_REQUIRED" }));
    expect(() => resolveIssueOrigin(p, "mp", 3)).toThrow(expect.objectContaining({ code: "SUBCONTRACT_PREDECESSOR_QUANTITY" }));
    expect(resolveIssueOrigin(p, "mp2", 3)).toBe("mp2");
    f.context.material_origin_id = "mp2";
    expect((await f.read()).origins.map(o => o.lot_id)).toEqual(["mp2"]);
  });
  it("ne propose jamais la matière brute à la place du retour de traitement réellement transféré", async () => {
    const f = fixture();
    withTreatment(f);
    f.rows.push(used(1, "tr"));
    const p = await f.read(true);
    expect(p.origins).toEqual([{ lot_id: "tr", lot_code: "TR", kind: "TREATMENT", phase: 10, label: "DECOUPE", available_qty: 2 }]);
    expect(() => resolveIssueOrigin(p, "mp", 1)).toThrow();
    f.data.transfers[0].successor_operation_id = "other";
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED");
  });
  it("exclut un autre OF, un retour non libéré et la mauvaise origine d’un retour groupé", async () => {
    const f = fixture();
    withTreatment(f);
    f.rootRows[0].root = "other";
    expect((await f.read()).origins).toEqual([]);
    f.rootRows[0].root = "mp";
    f.data.transfers[0].effective = 0;
    expect((await f.read()).origins).toEqual([]);
    f.data.transfers[0].effective = 3;
    f.data.external[0].ofId = 82;
    expect((await f.read()).origins).toEqual([]);
  });
  it("signale une phase déjà clôturée sans départ au lieu de proposer un double envoi", async () => {
    const f = fixture();
    f.context.operation_status = "DONE";
    f.operation.canStart = false;
    expect(await f.read()).toMatchObject({ suggested_qty: 0, blocker: {
      code: "OPERATION_NOT_READY", message: expect.stringContaining("sans départ enregistré"),
    } });
  });
  it("respecte les contrôles qualité, sans perte de la lecture du dossier", async () => {
    const f = fixture();
    f.statuses.set("mp", "QUARANTAINE");
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_QUALITY_BLOCK");
    f.operation.canStart = false;
    f.operation.blockers.push({ message: "Contrôle requis" });
    expect((await f.read()).blocker).toEqual({ code: "OPERATION_NOT_READY", message: "Contrôle requis" });
    ready.check.mockRejectedValue(new HttpError(409, "OPERATION_NOT_READY", "Contrôle requis"));
    await expect(f.read(true)).rejects.toMatchObject({ code: "OPERATION_NOT_READY" });
  });
  it("écarte la fourniture par le prestataire, le dossier détaché et l’absence de prédécesseur", async () => {
    const f = fixture();
    f.context.supplier_material = true;
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_SUPPLIER_DISPATCH_NOT_REQUIRED");
    f.context.supplier_material = false;
    f.context.attached = false;
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_PACKAGE_NOT_ELIGIBLE");
    f.context.attached = true;
    f.data.upstream = [];
    expect((await f.read()).blocker?.code).toBe("SUBCONTRACT_PREDECESSOR_REQUIRED");
  });
});

describe("plafond physique distinct de la quantité commerciale", () => {
  it("laisse 1 par défaut, ne propose le forfait que si le plafond est prouvé", async () => {
    const f = fixture();
    Object.assign(f.context, { line_qty: 1, flat_fee_max_qty: 5 });
    const result = await f.read();
    expect(result).toMatchObject({ remaining_qty: 1, suggested_qty: 1, flat_fee_max_qty: 5 });
    expect(f.query.mock.calls[0][1]).toEqual(["ext", "line", true]);
  });
  it("autorise le solde de l’encours validé une fois le forfait confirmé", async () => {
    const f = fixture();
    f.context.line_qty = 1;
    f.rows.push(used(2));
    const result = await readIssueProposalTx({ query: f.query } as unknown as PoolClient,
      { ...pack, billing_mode: "FLAT_FEE" }, true, true);
    expect(result).toMatchObject({ remaining_qty: 3, suggested_qty: 3, issued_qty: 2 });
    expect(f.query.mock.calls[0][1]).toEqual(["ext", "line", false]);
    expect(result).not.toHaveProperty("flat_fee_max_qty");
  });
  it("un forfait ne contourne ni la disponibilité de la phase, ni une ligne annulée", async () => {
    for (const line_qty of [1, 0]) {
      const f = fixture();
      f.context.line_qty = line_qty;
      const result = await readIssueProposalTx({ query: f.query } as unknown as PoolClient,
        { ...pack, qty_planned: 100, billing_mode: "FLAT_FEE" }, false, true);
      expect(result.suggested_qty).toBe(line_qty === 1 ? 5 : 0);
    }
  });
});
