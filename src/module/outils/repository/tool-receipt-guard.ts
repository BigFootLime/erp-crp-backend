import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

/**
 * L’écran Réceptions et l’entrée hors commande possèdent chacun leur propre
 * reprise. Un même BL ne doit jamais alimenter les deux circuits.
 * Les fractions d’une même livraison restent gérées par Réceptions.
 */
export async function assertToolReceiptNotPostedTx(
  tx: PoolClient, channel: "purchase-order" | "direct", toolId: number, supplierId: string | null, bill: string | null,
) {
  if (!supplierId || !bill?.trim()) return
  if (channel === "purchase-order") {
    const { rows } = await tx.query("SELECT to_regclass('public.outillage_tool_actual_purchase_prices') IS NOT NULL AS enabled")
    // L’extension de prix réels n’est installée que sur certaines bases.
    if (!rows[0]?.enabled) return
  }
  const parameters = [toolId, supplierId, bill.trim()]
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended(
    'tool-receipt:' || $1::integer || ':' || $2::uuid || ':' || lower($3::text),0))`, parameters)
  const { rows } = await tx.query<{ recorded: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM public.outillage_tool_actual_purchase_prices p
       WHERE p.id_outil=$1 AND p.fournisseur_id=$2 AND lower(trim(p.purchase_source_ref))=lower($3)
    ) AS recorded`, parameters)
  if (rows[0]?.recorded) {
    throw new HttpError(409,"TOOL_RECEIPT_ALREADY_RECORDED","Ce bon a déjà été enregistré pour cet outil et ce fournisseur. Vérifiez le journal avant de poursuivre.")
  }
  if (channel === "direct") {
    const existing = await tx.query(`
      SELECT 1 FROM public.receptions_fournisseurs r
      JOIN public.reception_fournisseur_lignes l ON l.reception_id=r.id
      WHERE r.fournisseur_id=$2 AND lower(trim(r.supplier_reference))=lower($3)
        AND l.receipt_tool_id=$1 AND r.confirmation_state IS DISTINCT FROM 'DRAFT'
        AND (r.status IN ('OPEN','CLOSED') OR EXISTS (
          SELECT 1 FROM public.reception_tool_stock_receipts src WHERE src.receipt_line_id=l.id
        ))
      LIMIT 1`, parameters)
    if (existing.rows.length) {
      throw new HttpError(409,"TOOL_RECEIPT_ALREADY_RECORDED","Ce bon a déjà été pointé dans Réceptions. Vérifiez le dossier de réception et le journal de l’outil.")
    }
  }
}
