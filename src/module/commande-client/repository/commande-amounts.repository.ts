import type { PoolClient } from "pg";

/**
 * Execute inside the order transaction, after the last line and before any
 * snapshot. Some installations have generated totals (ADR-0044), others have
 * ordinary numeric columns. Never assign to a generated column.
 */
export async function syncCommandeAmounts(tx: Pick<PoolClient, "query">, orderId: string) {
  const columns = await tx.query<{ attname: string }>(
    `SELECT attname FROM pg_attribute
     WHERE attrelid = 'public.commande_ligne'::regclass
       AND attname IN ('total_ht', 'total_ttc') AND NOT attisdropped AND attgenerated = ''`,
  );
  const writable = new Set(columns.rows.map(column => column.attname));
  const assignments: string[] = [];
  const ht = "round(quantite * prix_unitaire_ht * (1 - COALESCE(remise_ligne, 0) / 100.0), 2)";
  if (writable.has("total_ht")) assignments.push(`total_ht = ${ht}`);
  if (writable.has("total_ttc")) {
    assignments.push(`total_ttc = round(${writable.has("total_ht") ? ht : "total_ht"} * (1 + COALESCE(taux_tva, 0) / 100.0), 2)`);
  }
  if (assignments.length) {
    await tx.query(
      `UPDATE public.commande_ligne SET ${assignments.join(", ")} WHERE commande_id = $1::bigint`,
      [orderId],
    );
  }
  // The global discount applies to persisted merchandise only. Shipping is an agreed net fee.
  await tx.query(
    `UPDATE public.commande_client c
     SET total_ht = round(lines.ht * (1 - COALESCE(c.remise_globale, 0) / 100.0), 2)
                   + COALESCE(c.shipping_fee_ht,0),
         total_ttc = round(lines.ht * (1 - COALESCE(c.remise_globale, 0) / 100.0), 2)
                   + round((lines.ttc - lines.ht) * (1 - COALESCE(c.remise_globale, 0) / 100.0), 2)
                   + COALESCE(c.shipping_fee_ht + round(c.shipping_fee_ht*c.shipping_fee_tax_rate_percent/100,2),0)
     FROM (
       SELECT COALESCE(sum(total_ht), 0) AS ht, COALESCE(sum(total_ttc), 0) AS ttc
       FROM public.commande_ligne WHERE commande_id = $1::bigint
     ) lines
     WHERE c.id = $1::bigint`,
    [orderId],
  );
}
