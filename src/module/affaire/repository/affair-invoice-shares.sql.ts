import { invoiceBalanceJoins } from "../../facturation/repository/invoice-balance-read.sql";

// Use differences between cumulative rounded amounts. Each cent lands once,
// including on invoices with three or more affairs or a single-cent payment.
function prorata(amount: string, weight: string, partition = "invoice_parts"): string {
  const upto = `SUM(${weight}) OVER (${partition} ROWS UNBOUNDED PRECEDING)`;
  const total = `SUM(${weight}) OVER (${partition} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`;
  return `CASE WHEN ${total} > 0 THEN
    ROUND((${amount}) * ${upto} / ${total}, 2)
      - ROUND((${amount}) * (${upto} - ${weight}) / ${total}, 2)
    WHEN ROW_NUMBER() OVER ${partition} = 1 THEN (${amount}) ELSE 0 END`;
}

export const paymentShareSql = prorata("pay.total_paye_ttc", "GREATEST(0,total_ttc-credit_ttc)");

export const issuedInvoice = `(f.document_status='ISSUED' OR
  (f.document_status='LEGACY' AND lower(f.statut) IN
    ('issued','emis','emise','envoyee','payee','paye','paid','partially_paid','overdue','en_retard')))`;

// Keep the commercial ledger read-only. Determine ALL parts of each relevant
// invoice before selecting the requested affair; a page filter must never
// change either the denominator or the rounding order.
export function affairInvoiceShares(scope: "a.id" | "$1::bigint"): string {
  return `
    WITH candidates AS (
      SELECT direct.id FROM public.facture direct WHERE direct.affaire_id=${scope}
      UNION
      SELECT src.facture_id
      FROM public.bon_livraison delivery
      JOIN public.bon_livraison_ligne line ON line.bon_livraison_id=delivery.id
      JOIN public.facture_source_allocations src ON src.source_type='DELIVERY_LINE'
        AND src.source_line_id=line.id::text AND src.source_id=delivery.id::text
        AND src.allocation_status='CONSUMED'
      WHERE delivery.affaire_id=${scope}
    )
    SELECT f.id, f.numero, f.statut, f.date_emission, f.date_echeance, f.updated_at,
      f.document_status='LEGACY' AND NOT EXISTS (
        SELECT 1 FROM public.facture_source_allocations legacy_src
        WHERE legacy_src.facture_id=f.id AND legacy_src.allocation_status='CONSUMED'
      ) AS legacy_unallocated, f.total_ttc AS invoice_total_ttc, part.*,
      GREATEST(0, part.total_ttc - part.credit_ttc - part.paid_ttc) AS remaining_ttc
    FROM candidates
    JOIN public.facture f ON f.id=candidates.id
    JOIN public.affaire target ON target.id=${scope} AND target.client_id=f.client_id
    ${invoiceBalanceJoins}
    CROSS JOIN LATERAL (
      WITH source_lines AS (
        SELECT l.id AS line_id, COALESCE(bl.affaire_id, charge.affair_id, f.affaire_id) AS affair_id,
          SUM(COALESCE(src.amount_ex_tax, l.total_ht, 0)) AS ht,
          SUM(COALESCE(src.amount_incl_tax, l.total_ttc, 0)) AS ttc
        FROM public.facture_ligne l
        LEFT JOIN public.facture_source_allocations src ON src.facture_id=f.id
          AND src.facture_ligne_id=l.id AND src.source_type='DELIVERY_LINE'
          AND src.allocation_status='CONSUMED'
        LEFT JOIN public.bon_livraison_ligne dl ON dl.id=CASE
          WHEN src.source_line_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN src.source_line_id::uuid END
        LEFT JOIN public.bon_livraison bl ON bl.id=dl.bon_livraison_id
          AND bl.id::text=src.source_id AND bl.client_id=f.client_id
        LEFT JOIN LATERAL (
          SELECT alloc.livraison_affaire_id AS affair_id
          FROM public.delivery_urgency_order_charges ch
          JOIN public.delivery_urgency_requests req ON req.id=ch.request_id
          JOIN public.commande_ligne_affaire_allocation alloc ON alloc.id=req.beneficiary_allocation_id
          WHERE l.snapshot_json->>'source_type'='ORDER_CHARGE' AND ch.client_id=f.client_id
            AND ch.id::text=l.snapshot_json->>'source_line_id' AND ch.commande_id=alloc.commande_id
          UNION ALL
          SELECT delivery.affaire_id AS affair_id
          FROM public.facture_shipping_charges shipping
          JOIN public.bon_livraison_ligne anchor ON anchor.id=shipping.delivery_line_id
          JOIN public.bon_livraison delivery ON delivery.id=anchor.bon_livraison_id
          WHERE shipping.facture_id=f.id AND shipping.facture_ligne_id=l.id AND delivery.client_id=f.client_id
        ) charge ON TRUE
        WHERE l.facture_id=f.id
        GROUP BY l.id, COALESCE(bl.affaire_id, charge.affair_id, f.affaire_id)
      ), line_credits AS (
        SELECT s.*, ${prorata("COALESCE(notes.credit,0)", "s.ttc", "line_parts")} AS credit
        FROM source_lines s
        LEFT JOIN LATERAL (
          SELECT SUM(asa.amount_ttc) AS credit FROM public.avoir_source_allocations asa
          WHERE asa.facture_id=f.id AND asa.facture_ligne_id=s.line_id AND asa.allocation_status='CONSUMED'
        ) notes ON TRUE
        WINDOW line_parts AS (PARTITION BY s.line_id ORDER BY s.affair_id NULLS LAST)
      ), weights AS (
        SELECT affair_id, SUM(ht) AS ht, SUM(ttc) AS ttc, SUM(credit) AS credit
        FROM line_credits GROUP BY affair_id
        UNION ALL
        SELECT f.affaire_id, f.total_ht, f.total_ttc, 0 WHERE NOT EXISTS (SELECT 1 FROM source_lines)
      ), parts AS (
        SELECT affair_id, COUNT(*) OVER ()>1 AS shared_invoice, credit,
          ${prorata("f.total_ht", "ht")} AS total_ht,
          ${prorata("f.total_ttc", "ttc")} AS total_ttc
        FROM weights WINDOW invoice_parts AS (ORDER BY affair_id NULLS LAST)
      ), net AS (
        SELECT *, GREATEST(0, total_ttc-credit) AS after_direct,
          av.total_avoirs_ttc - SUM(credit) OVER () AS residual
        FROM parts
      ), credits AS (
        SELECT *, credit + ${prorata("residual", "after_direct")} AS credit_ttc
        FROM net WINDOW invoice_parts AS (ORDER BY affair_id NULLS LAST)
      ), paid AS (
        SELECT *, ${paymentShareSql} AS paid_ttc
        FROM credits WINDOW invoice_parts AS (ORDER BY affair_id NULLS LAST)
      )
      SELECT shared_invoice, total_ht, total_ttc, credit_ttc, paid_ttc,
        (SELECT COUNT(DISTINCT asa.avoir_id) FROM public.avoir_source_allocations asa
          JOIN source_lines lines ON lines.line_id=asa.facture_ligne_id
          WHERE asa.facture_id=f.id AND asa.allocation_status='CONSUMED'
            AND lines.affair_id=paid.affair_id)
        + CASE WHEN credit_ttc>credit THEN (
          SELECT COUNT(*) FROM public.avoir legacy
          WHERE legacy.facture_id=f.id AND legacy.statut IN ('ISSUED','emis','emise','envoyee')
            AND NOT EXISTS (SELECT 1 FROM public.avoir_source_allocations asa WHERE asa.avoir_id=legacy.id)
        ) ELSE 0 END AS credit_count
      FROM paid WHERE affair_id=${scope}
    ) part
    WHERE ${issuedInvoice}
  `;
}
