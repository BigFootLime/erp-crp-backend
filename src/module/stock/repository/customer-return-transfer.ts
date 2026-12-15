import { assertCustomerReturnPosition } from "../../qualite/repository/customer-return-position";
import type { Pool, PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { assertQualityEligibility } from "../../qualite/domain/quality-release";
import {
  assertOperationalLotQualityEligibility,
  readOperationalLotQualityEligibility,
} from "../../qualite/repository/quality-operational-gate.repository";

type Transfer = {
  lotId: string | null;
  unit: string | null;
  qty: number;
  source: string;
  destination: string;
};

function leavesQuarantine(move: Transfer) {
  return move.lotId && (move.source === "QUARANTINE" || move.source === "SCRAP") &&
    move.destination !== "QUARANTINE" && move.destination !== "SCRAP";
}

// A transfer changes location, never the quality ledger. Count stock already outside
// quarantine across ALL warehouses. Only the still reserved part of an active hold
// on that same batch is already charged in the gate. A consumed or expired hold
// cannot discount stock still present. A missing location is not proof of isolation.
async function checkTransfer(tx: PoolClient, move: Transfer, posting: boolean) {
  if (!move.lotId) return;
  const returned = await tx.query("SELECT 1 FROM public.delivery_customer_returns WHERE lot_id=$1::uuid", [move.lotId]);
  if (!returned.rows.length) return;

  // Posting takes the common lot/quality/commitment locks BEFORE reading positions
  // or locking stock levels. A concurrent transfer must finish before the next
  // statement reads its physical result. No quantity is consumed by this check.
  const input = { client: tx, lotId: move.lotId, unit: move.unit, qty: 0, purpose: "RESERVE" as const };
  const quality = posting ? await assertOperationalLotQualityEligibility(input) : await previewGate(input);

  await assertCustomerReturnPosition(tx, { lotId: move.lotId, qty: move.qty,
    operation: move.destination === "OUT" ? "WITHDRAW" : "TRANSFER" }, quality);
}

async function previewGate(input: Parameters<typeof readOperationalLotQualityEligibility>[0]) {
  const quality = await readOperationalLotQualityEligibility(input);
  assertQualityEligibility(quality.evaluationTarget, input.purpose, new Date(quality.evaluated_at));
  return quality;
}

export async function assertCustomerReturnTransfer(tx: PoolClient, move: Transfer) {
  if (leavesQuarantine(move)) await checkTransfer(tx, move, true);
}

export async function previewCustomerReturnTransfer(pool: Pick<Pool, "connect">, move: Transfer) {
  if (!leavesQuarantine(move)) return;
  const tx = await pool.connect();
  let destroy = false;
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await checkTransfer(tx, move, false);
    await tx.query("COMMIT");
  } catch (error) {
    try { await tx.query("ROLLBACK"); } catch { destroy = true; }
    throw error;
  } finally {
    tx.release(destroy);
  }
}
