import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readUrgentOrderStockProof } from "./urgent-stock-proof.repository";

const coverage = vi.hoisted(() => vi.fn());
vi.mock("./commande-ar-readiness.repository", () => ({ readOrderArCoverage: coverage }));
const valid = { complete: true, amounts_valid: true, has_of: false, missing_blanks: 0 };
const claim = { withdrawal_id: "posted", reservation_id: "held", cancelled_id: 85 };
function db(options: { eligible?: boolean; activated?: boolean; proof?: boolean } = {}) {
  const query = vi.fn()
    .mockResolvedValueOnce({ rows: options.eligible === false ? [] : [{ id: "66" }] })
    .mockResolvedValueOnce({ rows: [
      { checkpoint_code: "of_generation", status: "done" },
      { checkpoint_code: "planning_validation", status: options.activated === false ? "blocked" : "active" },
      { checkpoint_code: "ar_preparation", status: "pending" }, { checkpoint_code: "ar_sent", status: "pending" },
    ] })
    .mockResolvedValueOnce({ rows: [{ id: "held" }] })
    .mockResolvedValueOnce({ rows: options.proof === false ? [] : [claim, claim] });
  return { query } as unknown as PoolClient;
}

describe("accusé de réception après retrait urgent", () => {
  beforeEach(() => { coverage.mockReset().mockResolvedValue(valid); });
  it("n'avance que la commande couverte avec une preuve de l'annulation provoquée par le retrait", async () => {
    const tx = db();
    await expect(readUrgentOrderStockProof(tx, 66, "posted")).resolves.toEqual({
      withdrawal_ids: ["posted"], reservation_ids: ["held"], cancelled_of_ids: [85],
    });
    expect(coverage).toHaveBeenCalledWith(tx, 66);
    expect(tx.query).toHaveBeenLastCalledWith(expect.stringContaining("cancelled_beneficiary_of_ids"), [66, "posted"]);
  });
  it.each([{ eligible: false }, { activated: false }, { proof: false }])("ignore les dossiers hors circuit %o", async options => {
    expect(await readUrgentOrderStockProof(db(options), 66)).toBeNull();
    expect(coverage).not.toHaveBeenCalled();
  });
  it.each([{ complete: false }, { amounts_valid: false }, { has_of: true }, { missing_blanks: 1 }])("respecte les contrôles de couverture %o", async change => {
    coverage.mockResolvedValue({ ...valid, ...change });
    expect(await readUrgentOrderStockProof(db(), 66)).toBeNull();
  });
});
