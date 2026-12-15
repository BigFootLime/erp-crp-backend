// Mirrors lockInvoiceSettlement for read-only lists, reminders and order
// history. An advance settles the final invoice without a second cash receipt.
// Outer invoice alias is f. Keep NUMERIC until the DTO boundary.
function netPaymentSql(alias: string): string {
  return `${alias}.status NOT IN ('REJECTED','REVERSED')
    AND ${alias}.workflow_status <> 'REVERSED'
    AND ${alias}.reversal_of_id IS NULL`;
}

export const invoiceBalanceJoins = `
    LEFT JOIN LATERAL (
      SELECT public.fn_invoice_applied_prepayment_1268(f.id) AS applied,
        COALESCE((SELECT SUM(refund.amount_ttc) FROM public.customer_refunds_effective_1268 refund
                  WHERE refund.facture_id=f.id),0) AS refunded
    ) advance ON TRUE
    LEFT JOIN LATERAL (
      SELECT advance.applied AS total_acomptes_ttc,
        advance.refunded AS total_rembourse_ttc, (
        advance.applied - advance.refunded +
        COALESCE((
          SELECT SUM(pa.amount_ttc)
          FROM paiement_allocations pa
          JOIN paiement allocated_payment ON allocated_payment.id = pa.paiement_id
          WHERE pa.facture_id = f.id
            AND ${netPaymentSql("allocated_payment")}
        ), 0)
        + COALESCE((
          SELECT SUM(p.montant)
          FROM paiement p
          WHERE p.facture_id = f.id
            AND ${netPaymentSql("p")}
            AND NOT EXISTS (
              SELECT 1 FROM paiement_allocations pa WHERE pa.paiement_id = p.id
            )
        ), 0)
      ) AS total_paye_ttc
    ) pay ON TRUE
    LEFT JOIN LATERAL (
      SELECT (
        COALESCE((
          SELECT SUM(asa.amount_ttc)
          FROM avoir_source_allocations asa
          WHERE asa.facture_id = f.id AND asa.allocation_status = 'CONSUMED'
        ), 0)
        + COALESCE((
          SELECT SUM(a.total_ttc)
          FROM avoir a
          WHERE a.facture_id = f.id
            AND a.statut IN ('ISSUED','emis','emise','envoyee')
            AND NOT EXISTS (
              SELECT 1 FROM avoir_source_allocations asa WHERE asa.avoir_id = a.id
            )
        ), 0)
      ) AS total_avoirs_ttc
    ) av ON TRUE
`;
