import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import { readReceiptLotQualityEligibility } from "../qualite/repository/quality-operational-gate.repository";

type Db = Pick<PoolClient, "query">;

type SupplierReturn = {
  operation_id: string;
  receipt_line_id: string;
  order_line_id: string;
  lot_id: string;
  quantity: number;
  effective: number;
  created_at: string;
};

type SupplierTransfer = SupplierReturn & { successor_operation_id: string };

export async function supplierSubcontractAvailabilityInstalled(tx: Db) {
  return (await tx.query(
    "SELECT to_regclass('public.subcontract_supplier_receipt_proofs') IS NOT NULL AS installed",
  )).rows[0]?.installed === true;
}

/** Recheck the release on the original receipt lot. Physical transfers and
 * their immutable proof bind that release to one successor, not to the OF at large. */
export async function readSupplierSubcontractAvailabilityTx(tx: Db, predecessorIds: string[]) {
  const returns: SupplierReturn[] = [];
  const transfers: SupplierTransfer[] = [];
  if (!predecessorIds.length || !await supplierSubcontractAvailabilityInstalled(tx)) return { returns, transfers };

  const { rows } = await tx.query<Omit<SupplierReturn, "effective"> & {
    successor_operation_id: string | null;
    transferred: number;
    transferred_at: string | null;
    unit: string;
  }>(`
    SELECT proof.operation_id::text,proof.receipt_line_id::text,proof.order_line_id::text,proof.lot_id::text,
      proof.quantity::float8,proof.recorded_at::text AS created_at,line.stock_unit AS unit,
      batch.successor_operation_id::text,COALESCE(batch.released_quantity,0)::float8 AS transferred,
      batch.created_at::text AS transferred_at
    FROM public.subcontract_supplier_receipt_proofs proof
    JOIN public.reception_fournisseur_lignes line ON line.id=proof.receipt_line_id
    LEFT JOIN public.production_transfer_batches batch ON batch.supplier_subcontract_receipt_line_id=proof.receipt_line_id
      AND batch.operation_id=proof.operation_id
    WHERE proof.operation_id=ANY($1::uuid[]) ORDER BY proof.recorded_at,proof.receipt_line_id`, [predecessorIds]);

  for (const row of rows) {
    const release = await readReceiptLotQualityEligibility({
      client: tx, lotId: row.lot_id, receiptLineId: row.receipt_line_id, qty: 0, unit: row.unit,
    }).catch(error => {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      return null;
    });
    const effective = release?.eligibility.allowed
      ? Math.max(0, Math.min(row.quantity, release.target.qty_released))
      : 0;
    const receipt = {
      operation_id: row.operation_id, receipt_line_id: row.receipt_line_id, order_line_id: row.order_line_id,
      lot_id: row.lot_id, quantity: row.quantity, effective, created_at: row.created_at,
    };
    returns.push(receipt);
    if (row.successor_operation_id && row.transferred_at) transfers.push({
      ...receipt, successor_operation_id: row.successor_operation_id,
      quantity: row.transferred, effective: Math.min(effective, row.transferred), created_at: row.transferred_at,
    });
  }
  return { returns, transfers };
}
