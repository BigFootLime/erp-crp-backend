import { describe, it, expect, vi } from "vitest";
import type { PoolClient } from "pg";
import {
  readReceiptDispositionContext,
  readSubcontractReceiptOrigin,
  PRE_STOCK_RECEIPT_PREDICATE,
} from "./receipt-disposition-context.repository";
describe("NC receiving context", () => {
  it("does not invent a receiving source for an unbound NC", async () => {
    const query = vi.fn();
    expect(
      await readReceiptDispositionContext(
        { query } as unknown as PoolClient,
        "nc",
        null,
      ),
    ).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it("returns the receipt unit, unprocessed quantity and reconciliation state", async () => {
    const row = {
        receiptLineId: "receipt",
        unit: "u",
        remainingQty: 3,
        reconciliationRequired: true,
      },
      query = vi.fn().mockResolvedValue({ rows: [row] });
    expect(
      await readReceiptDispositionContext(
        { query } as unknown as PoolClient,
        "nc",
        "lot",
      ),
    ).toEqual(row);
    const [sql, args] = query.mock.calls[0];
    expect(args).toEqual(["lot", "nc"]);
    expect(sql).toContain(PRE_STOCK_RECEIPT_PREDICATE);
    expect(sql).toContain("qty_released");
    expect(sql).toContain("d.stock_movement_id IS NULL");
  });
  it("refuses an ambiguous receipt instead of choosing a physical source", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{}, {}] });
    await expect(
      readReceiptDispositionContext(
        { query } as unknown as PoolClient,
        "nc",
        "lot",
      ),
    ).rejects.toMatchObject({ code: "RECEIPT_DISPOSITION_AMBIGUOUS" });
  });
});

describe("origine d'une NC de traitement", () => {
  it("ne crée pas de filiation si la réception ou le lot est absent", async () => {
    const query = vi.fn();
    const tx = { query } as unknown as PoolClient;
    expect(await readSubcontractReceiptOrigin(tx, "nc", null, "lot")).toBeNull();
    expect(await readSubcontractReceiptOrigin(tx, "nc", "line", null)).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("retient uniquement la mise en quarantaine de cette NC et de ce lot", async () => {
    const source = { receiptNumber: "RF-16", originQty: 3, isolatedQty: 1, unit: "U", issueSequence: 2 };
    const query = vi.fn().mockResolvedValueOnce({ rows: [source] }).mockResolvedValueOnce({ rows: [source, source] });
    const tx = { query } as unknown as PoolClient;
    expect(await readSubcontractReceiptOrigin(tx, "nc", "line", "lot")).toEqual(source);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SUBCONTRACT_QUARANTINE_STOCK"), ["nc", "line", "lot"]);
    expect(await readSubcontractReceiptOrigin(tx, "nc", "line", "lot")).toBeNull();
  });
});
