import type { PoolClient } from "pg"
import { z } from "zod"
import { receiptBagAt } from "../../../shared/receipt-label-batches"
import { HttpError } from "../../../utils/httpError"
import { receiptStillIntactSql } from "../../production/repository/receipt-print-safety"

type Reservation = {
  reservation_id: string
  stock_batch_id: string | null
  location_id: string | null
  delivery_affair_id: number | null
}

const routing = z.object({
  physical_routing_applied: z.literal(true),
  destinations: z.array(z.object({
    lane: z.string(),
    location_id: z.string(),
    stock_batch_id: z.string(),
    reservations: z.array(z.object({ reservation_id: z.string() })),
  })),
})

type Receipt = {
  id: string
  quantity: number
  batches: unknown
  routing: unknown
  usable: boolean
}

function reject(message = "Sachet non vérifiable. Contrôlez le numéro du lot et les quantités au magasin."): never {
  throw new HttpError(409, "DELIVERY_BAG_MISMATCH", message)
}

// The printed suffix counts individual copies, not groups. It is not a lot
// identifier and must never be stripped on the client to authorize a pick.
export function matchReceiptBag(receipt: Receipt, position: number, rows: Reservation[], quantity: number) {
  const bag = receiptBagAt(receipt.batches, receipt.quantity, position)
  const distribution = routing.safeParse(receipt.routing)
  if (!receipt.usable || !distribution.success || rows.length === 0 || !bag?.lane) reject()
  if (bag.lane === "FREE") reject("Ce sachet va au stock libre. Prenez celui marqué « Attente de livraison ».")
  if (bag.lane === "ASSEMBLY") reject("Ce sachet est réservé au montage. Prenez celui marqué « Attente de livraison ».")
  if (quantity > bag.pieces) reject("Ce sachet seul ne couvre pas la quantité. Contrôlez tous les sachets de livraison puis scannez le QR du lot.")
  const destination = distribution.data.destinations.find(item => item.lane === "DELIVERY")
  if (!destination || !rows.every(row =>
    row.stock_batch_id === destination.stock_batch_id && row.location_id === destination.location_id &&
    (bag.affaire_id == null || row.delivery_affair_id === bag.affaire_id) &&
    destination.reservations.some(r => r.reservation_id === row.reservation_id)
  )) reject("Ce sachet ne correspond pas à cette réservation. Vérifiez la piste et l’affaire.")
  return { receipt_id: receipt.id, position, quantity: bag.pieces, lane: bag.lane }
}

export async function verifyReceiptBag(
  db: Pick<PoolClient, "query">, lotId: string, lotCode: string, scanned: string,
  rows: Reservation[], quantity: number,
) {
  const suffix = scanned.startsWith(lotCode + "-") ? scanned.slice(lotCode.length + 1) : ""
  if (!/^[1-9]\d{0,8}$/.test(suffix)) {
    throw new HttpError(409, "LOT_SCAN_MISMATCH", "Le code lu ne correspond pas au lot réservé.")
  }
  // An exact lot always takes precedence over a possible bag name. Keep
  // even a second historical receipt in the ambiguity check.
  const result = await db.query<Receipt>(
    `SELECT receipt.id::text, receipt.qty_ok::float8 AS quantity,
            receipt.result_payload->'label_batches' AS batches,
            receipt.result_payload->'lane_distribution' AS routing,
            (lot.lot_status = 'LIBERE' AND receipt.quality_status = 'LIBERE'
              AND movement.status = 'POSTED' AND movement.movement_type = 'IN'
              AND receipt.qty_ok = movement.qty
              AND NOT EXISTS (SELECT 1 FROM public.stock_movements undo
                WHERE undo.reversal_of_id = movement.id AND undo.status = 'POSTED')
              AND ${receiptStillIntactSql("movement")}) AS usable
       FROM public.of_receipts receipt
       JOIN public.lots lot ON lot.id = receipt.lot_id
       LEFT JOIN public.stock_movements movement ON movement.id = receipt.stock_movement_id
      WHERE receipt.lot_id = $1::uuid
        AND NOT EXISTS (SELECT 1 FROM public.lots collision WHERE collision.lot_code = $2)
      LIMIT 2`, [lotId, scanned],
  )
  if (result.rows.length !== 1) reject()
  return matchReceiptBag(result.rows[0], Number(suffix), rows, quantity)
}
