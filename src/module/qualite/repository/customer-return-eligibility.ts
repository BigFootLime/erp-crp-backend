import type { PoolClient } from "pg";
import type { EligibilityTarget, EligibilityVerdict, QualityEligibilityPurpose } from "../domain/quality-release";
import { readOperationalLotQualityEligibility } from "./quality-operational-gate.repository";

// The customer-return receipt is immutable. Use the same entitlement as a reservation,
// on a consistent read-only snapshot. An error must never fall back to SUM(all checks).
export async function readReturnedLotEligibility(
  db: { connect(): Promise<PoolClient> }, lotId: string, qty: number, purpose: QualityEligibilityPurpose
): Promise<{ target: EligibilityTarget; verdict: EligibilityVerdict }> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { target, eligibility, available, already_committed_qty } =
      await readOperationalLotQualityEligibility({ client, lotId, qty, purpose });
    await client.query("COMMIT");
    // eligibility tests the request plus existing commitments. The public response concerns
    // this request alone. Never report a reservation as a posted issue or a second release.
    const allowed = eligibility.allowed ? qty : Math.max(0, Math.min(qty, Number(available.toFixed(9))));
    const blocks = eligibility.blocks.map(block =>
      block.code === "QTY_NOT_RELEASED" && already_committed_qty > 0
        ? { ...block, message: `Quantité demandée : ${qty}. Disponible après réservations et sorties : ${allowed}.` }
        : block);
    return { target, verdict: { ...eligibility, qty_allowed: allowed, blocks } };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}
