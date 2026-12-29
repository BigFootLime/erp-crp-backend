import type { RequestHandler } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateGroupedReceipt } from "../controllers/grouped-receipts.controller";
import { operatorControl, stockProcessing } from "../controllers/receipt-processing.controller";

const f = vi.hoisted(() => ({
  query: vi.fn(), post: vi.fn(), direct: vi.fn(), line: vi.fn(), lot: vi.fn(), access: vi.fn(),
  expected: vi.fn(), saved: vi.fn(), acquire: vi.fn(), event: vi.fn(), release: vi.fn(),
}));
vi.mock("../../../config/database", () => ({ default: { connect: async () => ({ query: f.query, release: f.release }) } }));
vi.mock("../../../shared/codes/code-generator.service", () => ({ generateTransactionalBusinessCode: async () => "CQ-TEST" }));
vi.mock("../../production/controllers/production.controller", () => ({ buildAuditContext: () => ({ user_id: 7 }) }));
vi.mock("../../stock/domain/consumable-access", () => ({ consumableAccountRights: f.access }));
vi.mock("../../production/repository/production-preparation.repository", () => ({ preparationAudit: vi.fn() }));
vi.mock("../../production/repository/material-future-supply.repository", () => ({ lockFutureMaterialSupplyTx: vi.fn() }));
vi.mock("../../production/repository/of-material-receipts.repository", () => ({ lockMaterialReceiptRecipientsTx: async () => true }));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({}));
vi.mock("../../qualite/repository/quality-command-receipt.repository", () => ({ acquireIdempotency: f.acquire, saveReceipt: f.saved }));
vi.mock("../../qualite/repository/quality-material-lot-decision", () => ({ applyMaterialLotDecision: vi.fn() }));
vi.mock("../../qualite/repository/qualite.repository", () => ({ repoCreateNonConformityTx: vi.fn() }));
vi.mock("./receipt-quality-release.repository", () => ({ assertReceiptReleaseAvailable: vi.fn() }));
vi.mock("./receipt-processing.repository", () => ({
  processingEvent: f.event, getProcessingLine: async () => ({ id: "line", stage: "DONE" }),
  readProcessingLine: async () => ({
    version: 1, articleId: "article", stockUnit: "mm", unit: "barre", coefficient: 3000, received: 1,
    operatorControl: { kind: "MP", stockTogether: true, dimensions: [{ label: "Diamètre", valueMm: 20 }] },
  }),
}));
vi.mock("./receptions.repository", () => ({
  lockStockReceiptCommand: vi.fn(), repoCreateStockReceiptLocked: f.post, repoCreateStockReceipt: f.direct,
  repoCreateLine: f.line, repoCreateLotForLine: f.lot, closeFullyStockedMaterialReceipt: vi.fn(),
}));
vi.mock("./receipt-delivery-note.repository", () => ({ assertDeliveryNoteTx: async () => ["document"] }));
vi.mock("./receipt-subcontract-documents", () => ({}));
vi.mock("./expected-receipts.repository", () => ({ readExpectedReceiptLinesTx: f.expected }));
vi.mock("./off-stock-surplus.repository", () => ({ readOffStockSurplusTx: async () => new Map() }));
vi.mock("./receipt-tool-stock.repository", () => ({}));
vi.mock("./receipt-subcontract.repository", () => ({}));
vi.mock("./receipt-return-labels.repository", () => ({}));
vi.mock("./receipt-subcontract-supplier.repository", () => ({}));
vi.mock("./receipt-return-control.repository", () => ({}));
vi.mock("./treatment-receipt-access", () => ({}));

const id = "11111111-1111-4111-8111-111111111111";
const lineId = "22222222-2222-4222-8222-222222222222";
const idempotencyKey = "33333333-3333-4333-8333-333333333333";
const destination = { magasinId: "44444444-4444-4444-8444-444444444444", emplacementId: 12 };
const materialBars = [{ count: 1, lengthMm: 3000 }];
const traceability = { certificate_reference: "ABC", heat_number: "H" };
const pack = { quantity: 1, supplierLotCode: "SUP-A", traceability, materialBars };
const group = { idempotencyKey, lines: [{ lineId, expectedVersion: "v1", quantity: 2, destination, supplierLotCode: null,
  packs: [pack, { ...pack, supplierLotCode: "SUP-B" }], overReceiptReason: null }] };
const orderLine = { id: lineId, supplierId: "supplier", articleId: "article", unit: "barre", stockUnit: "mm", type: "MATIERE",
  version: "v1", coefficient: 3000, flowContext: { material: { barToCut: true } }, remaining: 2, stockManaged: true, qualityRequired: false };
const command = { idempotencyKey, expectedVersion: 1 };
const inspection = { ...command, kind: "MP", verdict: "CONFORME", inspection: { appearance: "OK", quantity: 1 },
  measurements: [{ label: "Diamètre", valueMm: 20, confirmed: true }], stock: { ...destination, materialBars } };
const label = (n: number) => ({ batchId: "batch-" + n, lotStatus: "LIBERE", bars: [{ id: "bar-" + n, code: "MP-800" + n + "-1", lengthMm: 3000 }] });
const movement = (n: number) => ({ stock_movement_id: "movement-" + n, idempotent_replay: false, materialBarLabels: [label(n)] });

async function invoke(name: RequestHandler, body: object) {
  const json = vi.fn(), next = vi.fn();
  await name({ params: { id, lineId }, body } as never, { json } as never, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  expect(json).toHaveBeenCalledOnce();
  return json.mock.calls[0][0];
}

beforeEach(() => {
  vi.resetAllMocks();
  let replay: object | undefined;
  f.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SELECT * FROM public.consumable_commands")) return { rows: replay ? [replay] : [] };
    if (sql.includes("INSERT INTO public.consumable_commands"))
      replay = { actor_id: 7, request_hash: values[5], response: JSON.parse(String(values[6])) };
    if (sql.includes("confirmation_state AS state")) return { rows: [{ id, number: "RF-TEST", state: "DRAFT", supplierId: "supplier", status: "OPEN" }] };
    if (sql.includes("FROM public.emplacements")) return { rows: [{ id: 12 }] };
    if (sql.includes("AS \"lotId\"")) return { rows: [{ lotId: "lot", supplierId: "supplier", status: "OPEN" }] };
    if (sql.includes("INSERT INTO public.quality_control\n")) return { rows: [{ id: "cq", correlationId: "corr" }] };
    if (sql.includes("INSERT INTO public.quality_release_decision")) return { rows: [{ id: "decision" }] };
    return { rows: [] };
  });
  f.acquire.mockResolvedValue({ idempotencyKey, requestHash: "proof" });
  f.access.mockResolvedValue({ receive: true });
  f.expected.mockResolvedValue({ items: [orderLine] });
  f.line.mockResolvedValueOnce({ id: "first" }).mockResolvedValueOnce({ id: "second" });
  f.lot.mockResolvedValueOnce({ lot_id: "A", lot_code: "MP-8001", receipt_quality_required: false })
    .mockResolvedValueOnce({ lot_id: "B", lot_code: "MP-8002", receipt_quality_required: false });
  f.post.mockResolvedValueOnce(movement(1)).mockResolvedValueOnce(movement(2));
});

describe("material bar labels on the receipt response only", () => {
  it("collects each posted supplier lot in order and suppresses them on grouped replay", async () => {
    const first = await invoke(validateGroupedReceipt, group);
    expect(first).toMatchObject({ state: "CONFIRMED", idempotent_replay: false, materialBarLabels: [label(1), label(2)] });
    const insert = f.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO public.consumable_commands"));
    expect(JSON.parse(insert![1][6])).not.toHaveProperty("materialBarLabels");
    const replay = await invoke(validateGroupedReceipt, group);
    expect(replay).toEqual({ id, state: first.state, number: first.number, documentIds: first.documentIds, lines: first.lines, idempotent_replay: true });
    expect(f.post).toHaveBeenCalledTimes(2);
  });

  it.each([true, null, undefined])("rolls back before posting or printing if the direct admission changed to %s", async required => {
    f.lot.mockReset().mockResolvedValueOnce({ lot_id: "A", lot_code: "MP-8001", receipt_quality_required: required });
    await expect(invoke(validateGroupedReceipt, group)).rejects.toMatchObject({ code: "BAR_RECEIPT_POLICY_CHANGED" });
    expect(f.post).not.toHaveBeenCalled();
    expect(f.query).toHaveBeenCalledWith("ROLLBACK");
  });

  it("never queues prints on a pending quality receipt", async () => {
    f.lot.mockReset().mockResolvedValueOnce({ lot_id: "A", lot_code: "MP-8001", receipt_quality_required: true });
    f.expected.mockResolvedValueOnce({ items: [{ ...orderLine, qualityRequired: true }] });
    const result = await invoke(validateGroupedReceipt, { idempotencyKey, lines: [{ ...group.lines[0], packs: [], traceability }] });
    expect(result.idempotent_replay).toBe(false);
    expect(result.lines[0].state).toBe("QUALITY_PENDING");
    expect(result).not.toHaveProperty("materialBarLabels");
    expect(f.post).not.toHaveBeenCalled();
  });

  it("returns no response if the next supplier lot cannot be posted", async () => {
    f.post.mockReset().mockResolvedValueOnce(movement(1)).mockRejectedValueOnce(new Error("second posting failed"));
    await expect(invoke(validateGroupedReceipt, group)).rejects.toThrow("second posting failed");
    expect(f.query).toHaveBeenCalledWith("ROLLBACK");
  });

  it("adds only the effects of immediate stock on a new operator control", async () => {
    const first = await invoke(operatorControl, inspection);
    expect(first).toMatchObject({ released: 3000, stockMovementId: "movement-1", materialBarLabels: [label(1)], idempotent_replay: false });
    const saved = f.saved.mock.calls[0][0].resultPayload;
    expect(saved).not.toHaveProperty("materialBarLabels");
    expect(f.event.mock.calls[0][4]).not.toHaveProperty("materialBarLabels");
    f.acquire.mockResolvedValueOnce({ replay: saved });
    expect(await invoke(operatorControl, inspection)).toEqual({ ...saved, idempotent_replay: true });
    expect(f.post).toHaveBeenCalledOnce();
  });

  it("does not print from the inspection alone", async () => {
    const result = await invoke(operatorControl, { ...inspection, inspection: undefined, stock: undefined });
    expect(result).toMatchObject({ released: 3000, idempotent_replay: false });
    expect(result).not.toHaveProperty("materialBarLabels");
    expect(f.post).not.toHaveBeenCalled();
  });

  it("returns the same movement identifier on replay without duplicating labels", async () => {
    f.direct.mockResolvedValueOnce(movement(1)).mockResolvedValueOnce({ stock_movement_id: "movement-1", idempotent_replay: true });
    const stock = { ...command, ...destination, quantity: 1, materialBars };
    expect(await invoke(stockProcessing, stock)).toEqual({ id: "line", stockMovementId: "movement-1", stage: "DONE", idempotent_replay: false, materialBarLabels: [label(1)] });
    expect(await invoke(stockProcessing, stock)).toEqual({ id: "line", stockMovementId: "movement-1", stage: "DONE", idempotent_replay: true });
  });

  it("keeps the dedicated write permission", async () => {
    f.access.mockResolvedValue({ documents: true, receive: false, treatmentReturn: false });
    await expect(invoke(stockProcessing, {})).rejects.toMatchObject({ code: "RECEIPT_PROCESSING_FORBIDDEN" });
    await expect(invoke(operatorControl, inspection)).rejects.toMatchObject({ code: "RECEIPT_PROCESSING_FORBIDDEN" });
    await expect(invoke(validateGroupedReceipt, group)).rejects.toMatchObject({ code: "RECEIPT_CONFIRMATION_FORBIDDEN" });
    expect(f.post).not.toHaveBeenCalled();
    expect(f.direct).not.toHaveBeenCalled();
  });
});
