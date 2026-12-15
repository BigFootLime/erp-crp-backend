import pool from "../../../config/database";
import type { PoolClient } from "pg";
import type { ProformaSourceQueryDTO } from "../validators/proforma.validators";
import { invoiceBalanceJoins } from "./invoice-balance-read.sql";
import { readProformaOrderSources } from "./proforma-source.repository";

// Scope by a concrete order or human reference. Do not fetch every allocation
// in the ERP or send prices from the browser when the preview is requested.
export async function repoSuggestProformaSources(query: ProformaSourceQueryDTO) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const rows = (await tx.query<{ id: string; customer: string }>(`
      SELECT a.id::text, COALESCE(NULLIF(c.company_name,''),c.client_code,cc.client_id) AS customer
      FROM public.commande_ligne_affaire_allocation a
      JOIN public.commande_client cc ON cc.id=a.commande_id
      JOIN public.affaire aff ON aff.id=a.livraison_affaire_id
      JOIN public.clients c ON c.client_id=cc.client_id
      WHERE cc.order_type <> 'INTERNE' AND a.qty_ordered>0
        AND ($1::bigint IS NULL OR cc.id=$1::bigint)
        AND ($2::text IS NULL OR cc.numero ILIKE $2 OR cc.code_client ILIKE $2 OR aff.reference ILIKE $2
          OR c.company_name ILIKE $2 OR c.client_code ILIKE $2)
      ORDER BY cc.id DESC,a.id LIMIT 201
    `, [query.commande_id ?? null, query.q ? "%" + query.q.replace(/[\\%_]/g, "\\$&") + "%" : null])).rows;
    const ids = rows.slice(0,200).map(row => Number(row.id));
    const sources = ids.length ? await readProformaOrderSources(tx, ids, false) : [];
    const byId = new Map(sources.map(source => [source.allocation_id, source]));
    const items = ids.map((id,index) => {
      const row = byId.get(id)!;
      return {
        allocation_id: id, commande_id: row.commande_id, order_reference: row.order_reference,
        customer: rows[index]!.customer, affaire_reference: row.affaire_reference,
        client_id: row.client_id, currency: row.currency, code_piece: row.code_piece,
        designation: row.designation, quantity: row.quantity, unit: row.unit,
        requirement: row.prepayment_requirement, billing_parts: row.billing_shares.length
          ? row.billing_shares.map(({ billed_client_id,quantity }) => ({ billed_client_id,quantity }))
          : [{ billed_client_id: row.client_id, quantity: row.quantity }],
        proforma_id: row.bound_proforma_status === "CANCELLED" ? null : row.bound_proforma_id,
        proforma_reference: row.bound_proforma_reference,
        disabled_reason: row.client_blocked ? "Client bloqué"
          : ["ANNULE","ANNULEE","CANCELLED"].includes(row.affaire_status) ? "Affaire annulée"
          : row.has_active_delivery ? "Bon de livraison déjà prêt ou expédié"
          : row.unit_price_ex_tax === null || row.tax_rate_percent === null ? "Prix ou TVA à compléter sur la commande"
          : null,
      };
    });
    await tx.query("COMMIT");
    return { items, truncated: rows.length > ids.length };
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

/** Show earlier drafts as well as issued advances so that an interrupted
 * workflow can be resumed instead of creating a second invoice. */
export async function readProformaDeposits(tx: Pick<PoolClient, "query">, proformaId: string) {
  return (await tx.query(`
    SELECT part.id::text AS part_id,src.id::text AS source_id, f.id::text AS invoice_id,
           f.numero AS invoice_reference, f.document_status, src.amount_ex_tax::numeric(18,2)::text AS amount_ex_tax,
           src.amount_incl_tax::numeric(18,2)::text AS amount_incl_tax,
           GREATEST(0, f.total_ttc - pay.total_paye_ttc - av.total_avoirs_ttc)::numeric(18,2)::text AS invoice_remaining
    FROM public.proforma_affair_lines line
    JOIN public.proforma_billing_parts part ON part.proforma_line_id=line.id
    JOIN public.facture_source_allocations src ON src.source_line_id=part.id::text
      AND src.source_type='DEPOSIT' AND src.allocation_status IN ('DRAFT','CONSUMED')
    JOIN public.facture f ON f.id=src.facture_id AND f.client_id=part.billed_client_id
    ${invoiceBalanceJoins}
    WHERE line.proforma_id=$1::uuid
    ORDER BY line.allocation_id,part.id,f.id,src.id
  `, [proformaId])).rows;
}

/** Suggestions only. repoAssignProformaReceipts takes locks and independently
 * rechecks both budgets, currency, customer, payment and invoice on submission. */
export async function repoListProformaReceipts(id: string) {
  const options = await pool.query(`
    SELECT part.id::text AS part_id,src.id::text AS deposit_source_id,
      alloc.id::text AS payment_allocation_id,pay.code AS payment_code,pay.reference AS payment_reference,
      pay.date_paiement::date::text AS payment_date,f.numero AS invoice_reference,
      f.id::text AS invoice_id,alloc.amount_ttc::numeric(18,2)::text AS allocated,
      used.linked::numeric(18,2)::text AS assigned,
      GREATEST(0, LEAST(alloc.amount_ttc-used.pay_used, src.amount_incl_tax-used.source_used))::numeric(18,2)::text AS available
    FROM public.proforma_client p
    JOIN public.proforma_affair_lines line ON line.proforma_id=p.id
    JOIN public.proforma_billing_parts part ON part.proforma_line_id=line.id
    JOIN public.proforma_deposit_sources binding ON binding.proforma_billing_part_id=part.id
    JOIN public.facture_source_allocations src ON src.id=binding.facture_source_allocation_id
      AND src.source_type='DEPOSIT' AND src.allocation_status='CONSUMED'
    JOIN public.facture f ON f.id=src.facture_id AND f.document_status='ISSUED'
      AND f.client_id=part.billed_client_id AND f.currency=p.currency
    JOIN public.paiement_allocations alloc ON alloc.facture_id=f.id
    JOIN public.paiement pay ON pay.id=alloc.paiement_id AND pay.client_id=part.billed_client_id
      AND pay.currency=p.currency AND pay.status IN ('UNALLOCATED','PARTIALLY_ALLOCATED','ALLOCATED')
      AND pay.workflow_status IN ('RECORDED','ALLOCATED') AND pay.reversal_of_id IS NULL
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(net) FILTER (WHERE payment_allocation_id=alloc.id),0) AS pay_used,
             COALESCE(sum(net) FILTER (WHERE deposit_source_id=src.id),0) AS source_used,
             COALESCE(sum(net) FILTER (WHERE payment_allocation_id=alloc.id AND deposit_source_id=src.id),0) AS linked
      FROM (
        SELECT r.payment_allocation_id,r.deposit_source_id,r.amount_ttc -
          COALESCE((SELECT sum(amount_ttc) FROM public.proforma_receipt_releases WHERE assignment_id=r.id),0) AS net
        FROM public.proforma_receipt_assignments r
        WHERE r.payment_allocation_id=alloc.id OR r.deposit_source_id=src.id
      ) receipts
    ) used
    WHERE p.id=$1::uuid AND p.status='ISSUED'
    ORDER BY line.allocation_id,part.id,f.id,pay.date_paiement,pay.id,alloc.id,src.id
  `, [id]);
  return { items: options.rows };
}
