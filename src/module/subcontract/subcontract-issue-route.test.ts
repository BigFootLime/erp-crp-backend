import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../utils/httpError";
import { subcontractIssueSchema, subcontractLedgerSchema } from "./subcontract-input.validators";

const f = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), proposal: vi.fn(), bind: vi.fn(), audit: vi.fn() }));
vi.mock("../../config/database", () => ({ default: { connect: async () => ({ query: f.query, release: f.release }) } }));
vi.mock("./subcontract-issue-proposal.repository", () => ({ readIssueProposalTx: f.proposal }));
vi.mock("./subcontract-flow.repository", () => ({ subcontractFlowInstalled: async () => true }));
vi.mock("./subcontract-audit.repository", () => ({ appendSubcontractAudit: f.audit }));
vi.mock("./subcontract-autocontrol.repository", () => ({
  bindSubcontractIssueAutocontrol: f.bind, readSubcontractDepartureReview: async (tx: unknown, issue_proposal: unknown) => ({ issue_proposal }),
  hashPaperSubcontractAttestations: () => null, readPaperSubcontractIssueHash: async () => null,
}));
vi.mock("../production/controllers/production.controller", () => ({ buildAuditContext: () => ({ user_id: 7 }) }));
vi.mock("./subcontract-flow.controller", () => ({ getFlow: vi.fn(), getCreationOptions: vi.fn(), postTransfer: vi.fn() }));
vi.mock("./subcontract-procurement.controller", () => ({ getProcurement: vi.fn(), postProcurement: vi.fn(), postDemands: vi.fn() }));
vi.mock("./subcontract-operation-completion.repository", () => ({ syncClosedSubcontractOperationTx: vi.fn() }));
vi.mock("./subcontract.repository", () => ({ repoListSubcontractWorkPackagesForOf: vi.fn() }));
vi.mock("../receptions/repository/receipt-processing-guard", () => ({ assertReceiptProcessingClosed: vi.fn() }));
import router from "./subcontract.routes";

const packageId = "00000000-0000-4000-8000-000000000101";
const lot = "00000000-0000-4000-8000-000000000102";
const op = "00000000-0000-4000-8000-000000000103";
const pack = { id: packageId, of_operation_id: op, supplier_order_line_id: "line", qty_planned: 4, unit: "U",
  status: "SENT", type: "SOUS_TRAITANCE", statut_ligne: "ACTIVE", order_status: "ENVOYEE" };
const event = { id: "ledger", package_id: packageId, event_type: "ISSUE", unit: "U", lot_id: lot, qty: 2 };
const proposal = { of_id: 77, origins: [{ lot_id: lot, available_qty: 3 }], available_qty: 3, remaining_qty: 4, blocker: null };

// Invoke Express handlers directly. No HTTP listener, application or database.
async function invoke(path: string, body: unknown) {
  const match = router.stack.find(layer => layer.route?.path === path &&
    (path !== "/" || layer.route.stack.some(step => (step as { method?: string }).method === "post")))!.route!.stack;
  const handler = match[match.length - 1].handle as (...args: unknown[]) => Promise<void>;
  const req = { body, params: { id: packageId }, header: () => "same-key-001", user: { id: 7, role: "Production Achat" } };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  const next = vi.fn();
  await handler(req, res, next);
  return { res, next };
}
let replay = false;
let quality = "LIBERE";
const sql = () => f.query.mock.calls.map(([text]) => String(text));
beforeEach(() => {
  vi.resetAllMocks();
  replay = false;
  quality = "LIBERE";
  f.proposal.mockResolvedValue(proposal);
  f.bind.mockResolvedValue([]);
  f.query.mockImplementation(async (stmt: string) => {
    if (stmt.startsWith("SELECT p.*")) return { rows: [{ ...pack, ledger: [] }] };
    if (stmt.startsWith("SELECT id,package_id")) return { rows: replay ? [event] : [] };
    if (stmt.startsWith("SELECT lot_status")) return { rows: [{ lot_status: quality }] };
    if (stmt.startsWith("INSERT INTO public.subcontract_work_package_ledger")) return { rows: [{ id: event.id }] };
    if (/^(BEGIN|SELECT revision|SELECT pg_advisory|COMMIT|ROLLBACK)/.test(stmt)) return { rows: [] };
    throw new Error(stmt);
  });
});

describe("API départ lié à une phase", () => {
  it("projette le dossier et l’encours en lecture seule", async () => {
    const { res, next } = await invoke("/:id", undefined);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ issue_proposal: proposal }));
    expect(sql()[0]).toContain("READ ONLY");
    expect(f.proposal.mock.calls[0].slice(2)).toEqual([false, true]);
    expect(sql().at(-1)).toBe("COMMIT");
  });
  it("accepte l’absence d’identifiant pour ISSUE seulement et conserve les quantités entières", () => {
    const body = { qty: 2, unit: "U" };
    expect(subcontractIssueSchema.safeParse(body).success).toBe(true);
    expect(subcontractIssueSchema.safeParse({ ...body, qty: 1.2 }).success).toBe(false);
    expect(subcontractIssueSchema.safeParse({ ...body, lot_id: "foreign" }).success).toBe(false);
    expect(subcontractLedgerSchema.safeParse(body).success).toBe(false);
  });
  it("résout sous verrou, vérifie la qualité, audite, ne débite aucun stock", async () => {
    const { res, next } = await invoke("/:id/issues", { qty: 2, unit: "u" });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const insert = f.query.mock.calls.find(([stmt]) => String(stmt).startsWith("INSERT"));
    expect(insert?.[1]).toEqual([packageId, "ISSUE", lot, 2, "U", "same-key-001", 7, null]);
    expect(sql().join(" ")).not.toMatch(/stock_movements|stock_reservations|UPDATE public.lots/);
    const phaseLock = sql().findIndex(s => s.includes("pg_advisory_xact_lock(hashtext($1))"));
    expect(phaseLock).toBeGreaterThan(0);
    expect(f.query.mock.invocationCallOrder[phaseLock]).toBeLessThan(f.proposal.mock.invocationCallOrder[0]);
    expect(f.proposal.mock.calls[0].slice(2)).toEqual([true, true]);
    expect(f.bind.mock.calls[0][1]).toMatchObject({ lotId: lot, operationId: op, quantity: 2 });
    expect(f.audit.mock.calls[0][4]).toMatchObject({ lot, qty: 2 });
    expect(sql().at(-1)).toBe("COMMIT");
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("conserve le rejeu sans origine après le solde, et refuse une autre origine sous la même clé", async () => {
    replay = true;
    const { res } = await invoke("/:id/issues", { qty: 2, unit: "u" });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ idempotent_replay: true }));
    expect(f.proposal).not.toHaveBeenCalled();
    const conflict = await invoke("/:id/issues", { qty: 2, unit: "u", lot_id: op });
    expect(conflict.next.mock.calls[0][0].code).toBe("SUBCONTRACT_IDEMPOTENCY_KEY_REUSED");
    expect(f.audit).not.toHaveBeenCalled();
  });
  it("inscrit l’encours sans créer de lot et transmet la provenance au contrôle et à l’audit", async () => {
    f.proposal.mockResolvedValue({ ...proposal, source_kind: "WIP", origins: [], predecessors: [{ id: "mill" }] });
    const { res, next } = await invoke("/:id/issues", { qty: 1, unit: "U" });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(f.query.mock.calls.find(([stmt]) => String(stmt).startsWith("INSERT"))?.[1])
      .toEqual([packageId, "ISSUE", null, 1, "U", "same-key-001", 7, "mill"]);
    expect(f.bind.mock.calls[0][1]).toMatchObject({ lotId: null, operationId: op, wipPredecessorId: "mill", quantity: 1 });
    expect(f.audit.mock.calls[0][4]).toMatchObject({ lot: null, wip_predecessor_id: "mill", of_id: 77, qty: 1 });
    expect(sql().join(" ")).not.toMatch(/public\.lots|stock_movements|stock_reservations/);
    const rejected = await invoke("/:id/returns", { qty: 1, unit: "U", wip_predecessor_id: "mill" });
    expect(rejected.next.mock.calls[0][0]).toMatchObject({ status: 422 });
  });
  it("rejette toute provenance étrangère avant de chercher son état", async () => {
    const { next } = await invoke("/:id/issues", { qty: 1, unit: "U", lot_id: op });
    expect(next.mock.calls[0][0].code).toBe("SUBCONTRACT_WRONG_MATERIAL_ORIGIN");
    expect(sql().join(" ")).not.toContain("SELECT lot_status");
    expect(sql().at(-1)).toBe("ROLLBACK");
  });
  it("refuse une mise en quarantaine intervenue pendant la lecture", async () => {
    quality = "QUARANTAINE";
    const { next } = await invoke("/:id/issues", { qty: 1, unit: "U" });
    expect(next.mock.calls[0][0].code).toBe("SUBCONTRACT_QUALITY_BLOCK");
    expect(sql().at(-1)).toBe("ROLLBACK");
    expect(f.bind).not.toHaveBeenCalled();
  });
  it("annule le mouvement de garde si le contrôle préalable n’autorise pas le départ", async () => {
    f.bind.mockRejectedValue(new HttpError(409, "SUBCONTRACT_AUTOCONTROL_REQUIRED", "Contrôle requis"));
    const { next } = await invoke("/:id/issues", { qty: 1, unit: "U" });
    expect(next.mock.calls[0][0].code).toBe("SUBCONTRACT_AUTOCONTROL_REQUIRED");
    expect(sql().at(-1)).toBe("ROLLBACK");
    expect(f.audit).not.toHaveBeenCalled();
  });
  it("restitue un conflit métier si la garde WIP empêche une double attribution", async () => {
    const original = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (stmt: string) => {
      if (stmt.startsWith("INSERT")) throw Object.assign(new Error("SUBCONTRACT_WIP_EXCEEDED"), { code: "23514" });
      return original(stmt);
    });
    const { next } = await invoke("/:id/issues", { qty: 1, unit: "U" });
    expect(next.mock.calls[0][0]).toMatchObject({ status: 409, code: "SUBCONTRACT_WIP_EXCEEDED" });
    expect(sql().at(-1)).toBe("ROLLBACK");
    expect(f.audit).not.toHaveBeenCalled();
  });
});

describe("passage explicite d’une prestation à un forfait", () => {
  const line = "00000000-0000-4000-8000-000000000221";
  const old = { ...pack, supplier_order_line_id: line, qty_planned: "1.000", ged_evidence_document_id: lot,
    billing_mode: "PER_PIECE", row_version: 4 };
  const confirmed = { ...old, billing_mode: "FLAT_FEE", qty_planned: "100.000", row_version: 5 };
  const request = { supplier_order_line_id: line, of_operation_id: op, unit: "u", qty_planned: 100,
    billing_mode: "FLAT_FEE", expected_row_version: 4 };
  function arrange(previous: typeof old | null, eligible = true, conflict = false) {
    const fallback = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (stmt: string) => {
      if (stmt.startsWith("SELECT * FROM public.subcontract_work_packages")) return { rows: previous ? [previous] : [] };
      if (stmt.startsWith("SELECT 1 FROM public.authoritative_pdf_archives")) return { rows: conflict ? [{}] : [] };
      if (stmt.startsWith("SELECT 1 FROM public.subcontract_purchase_origins")) return { rowCount: 0, rows: [] };
      if (/^(INSERT INTO|UPDATE) public.subcontract_work_packages/.test(stmt)) return { rows: eligible ? [confirmed] : [] };
      return fallback(stmt);
    });
  }
  it("distingue la preuve d’un autre bon et ne change ni forfait ni stock", async () => {
    arrange(old, false, true);
    const { next } = await invoke("/", request);
    expect(next.mock.calls[0][0]).toMatchObject({ code: "SUBCONTRACT_EVIDENCE_MISMATCH" });
    expect(sql().at(-1)).toBe("ROLLBACK");
    expect(f.audit).not.toHaveBeenCalled();
  });
  it("convertit sans départ, sans prix modifié et sans ressaisie de la preuve", async () => {
    arrange(old);
    const { next, res } = await invoke("/", request);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(confirmed);
    expect(f.audit.mock.calls[0].slice(1)).toEqual([7, "SUBCONTRACT_FLAT_FEE_CONFIRMED", packageId,
      expect.objectContaining({ evidence: lot, previous_version: 4, qty_planned: 100, commercial_quantity: 1 })]);
    const [stmt, values] = f.query.mock.calls.find(([query]) => query.startsWith("UPDATE public.subcontract_work_packages"))!;
    expect(stmt).toContain("subcontract_flat_fee_limit");
    expect(values).toEqual([packageId, 100, 7, 4]);
    expect(sql().join(" ")).not.toMatch(/INSERT INTO public.subcontract_work_package_ledger|UPDATE public.commande_fournisseur/);
    expect(sql().at(-1)).toBe("COMMIT");
  });
  it("garde la confirmation identique lors d’un rejeu avec ancienne version", async () => {
    arrange(confirmed);
    const { next, res } = await invoke("/", request);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(f.audit).not.toHaveBeenCalled();
    expect(sql().some(stmt => /^(UPDATE|INSERT)/.test(stmt))).toBe(false);
  });
  it.each([
    [{ expected_row_version: undefined }, "SUBCONTRACT_PACKAGE_CHANGED"],
    [{ expected_row_version: 9 }, "SUBCONTRACT_PACKAGE_CHANGED"],
    [{ ged_evidence_document_id: op }, "SUBCONTRACT_PACKAGE_ALREADY_EXISTS"],
    [{ of_operation_id: lot }, "SUBCONTRACT_PACKAGE_ALREADY_EXISTS"],
    [{ unit: "KG" }, "SUBCONTRACT_PACKAGE_ALREADY_EXISTS"],
    [{}, "SUBCONTRACT_FLAT_FEE_NOT_ELIGIBLE"],
  ] as const)("refuse les conflits avant confirmation %j", async (changes, code) => {
    arrange(old, false);
    const { next } = await invoke("/", { ...request, ...changes });
    expect(next.mock.calls[0][0]).toMatchObject({ code });
    expect(sql().at(-1)).toBe("ROLLBACK");
    expect(f.audit).not.toHaveBeenCalled();
  });
  it("admet la pièce officielle applicable à la création sans justificatif saisi", async () => {
    arrange(null);
    const { next, res } = await invoke("/", { ...request, expected_row_version: undefined });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const [stmt, values] = f.query.mock.calls.find(([query]) => query.startsWith("INSERT INTO public.subcontract_work_packages"))!;
    expect(stmt).toContain("COALESCE($5::uuid,official.id)");
    expect(stmt).toContain("subcontract_flat_fee_limit");
    expect(values).toEqual([line, op, "U", 100, null, 7, expect.any(Array), "FLAT_FEE"]);
  });
  it.each([{ qty_planned: 1 }, { qty_planned: 2.5 }, { billing_mode: "AUTOMATIC" }, { billing_mode: undefined }])(
    "rejette une confirmation implicite ou une quantité ambiguë %j", async patch => {
      const { next } = await invoke("/", { ...request, ...patch });
      expect(next.mock.calls[0][0]).toMatchObject({ code: "SUBCONTRACT_INPUT_INVALID" });
      expect(f.query).not.toHaveBeenCalled();
    });
});
