import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { computeExactLineTotals, formatDecimal, moneyToCents, type ExactDocumentTotals } from "../domain/decimal-money";
import type { FacturePreviewLine, InvoiceDeliveryReference } from "../types/workflow.types";

type Db = Pick<PoolClient, "query">;
type Anchor = { commande_id:string|null; source_line_id:string; delivery_reference?:InvoiceDeliveryReference };
type Shipping = { commande_id:string; numero:string; client_id:string; currency:string;
  amount_ht:string; tax_rate_percent:string; delivery_line_id:string|null };

export const SHIPPING_RULE = "SHIPPING_ONCE_PER_ORDER";

export async function readInvoiceShippingChargesTx(tx:Db, args:{
  deliveries:readonly Anchor[]; clientId:string; currency:string; lock:boolean; invoiceId?:number;
}):Promise<FacturePreviewLine[]> {
  const anchors = [...args.deliveries].sort((a,b) => {
    const left = a.delivery_reference?.delivery_number ?? "", right = b.delivery_reference?.delivery_number ?? "";
    return left < right ? -1 : left > right ? 1 : a.source_line_id < b.source_line_id ? -1 : a.source_line_id > b.source_line_id ? 1 : 0;
  });
  const orders = [...new Set(anchors.map(a => a.commande_id).filter((id):id is string => !!id))];
  if (!orders.length) return [];
  // Lock even an order that currently has no fee. A concurrent modification
  // or another BL draft must be visible to the second READ COMMITTED statement.
  if (args.lock) await tx.query(`SELECT id FROM public.commande_client
    WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`, [orders]);
  const rows = (await tx.query<Shipping>(`
    SELECT cc.id::text AS commande_id,cc.numero,cc.client_id,cc.currency,
      cc.shipping_fee_ht::text AS amount_ht, cc.shipping_fee_tax_rate_percent::text AS tax_rate_percent,
      binding.delivery_line_id::text AS delivery_line_id
    FROM public.commande_client cc
    LEFT JOIN public.facture_shipping_charges binding ON binding.commande_id=cc.id
    WHERE cc.id=ANY($1::bigint[]) AND cc.shipping_fee_ht IS NOT NULL
      AND (($2::bigint IS NULL AND binding.commande_id IS NULL AND NOT public.order_shipping_started(cc.id))
        OR binding.facture_id=$2::bigint)
    ORDER BY cc.id`, [orders,args.invoiceId ?? null])).rows;
  return rows.map(row => {
    const anchor=anchors.find(a => a.commande_id===row.commande_id &&
      (row.delivery_line_id === null || a.source_line_id===row.delivery_line_id));
    if (!anchor || row.client_id!==args.clientId || row.currency!==args.currency)
      throw new HttpError(409,"SHIPPING_INVOICE_SCOPE_MISMATCH","Vérifiez le bon de livraison, le client et la devise des frais de port.");
    const totals=computeExactLineTotals({quantity:"1.000",unitPriceExTax:row.amount_ht,
      discountPercent:"0.0000",taxRatePercent:row.tax_rate_percent});
    return {source_type:"ORDER_CHARGE",source_id:row.commande_id,source_line_id:`shipping:${row.commande_id}`,
      shipping_delivery_line_id:anchor.source_line_id,
      ...(anchor.delivery_reference ? {delivery_reference:anchor.delivery_reference} : {}),
      designation:`Frais de port · ${row.numero}`,code_piece:null,quantity:"1.000",unit:"forfait",
      unit_price_ex_tax:row.amount_ht,discount_percent:"0.0000",tax_rate_percent:row.tax_rate_percent,
      total_ex_tax:totals.totalExTax,tax_amount:totals.taxAmount,total_incl_tax:totals.totalInclTax,
      pricing_version:`SHIPPING_V1:${row.commande_id}`,rule_code:SHIPPING_RULE};
  });
}

export async function bindInvoiceShippingChargeTx(tx:Db,args:{
  line:FacturePreviewLine;invoiceId:number;lineId:string;actor:number;
}) {
  const {line}=args;
  if (line.rule_code!==SHIPPING_RULE || line.source_type!=="ORDER_CHARGE" || !line.shipping_delivery_line_id)
    throw new HttpError(409,"SHIPPING_DELIVERY_REQUIRED","Le port doit rester associé à une ligne livrée.");
  // One non-transferable association per order, including after a credit.
  await tx.query(`INSERT INTO public.facture_shipping_charges
    (commande_id,facture_id,facture_ligne_id,delivery_line_id,created_by) VALUES($1::bigint,$2,$3,$4::uuid,$5)`,
    [line.source_id,args.invoiceId,args.lineId,line.shipping_delivery_line_id,args.actor]);
}

/** A separately agreed net charge receives neither a goods discount nor a deposit. */
export function includeShipping(totals:ExactDocumentTotals,fees:readonly FacturePreviewLine[]):ExactDocumentTotals {
  const net=fees.reduce((sum,line)=>sum+moneyToCents(line.total_ex_tax),0n);
  const tax=fees.reduce((sum,line)=>sum+moneyToCents(line.tax_amount),0n);
  return {...totals,subtotalExTax:formatDecimal(moneyToCents(totals.subtotalExTax)+net,2),
    totalExTax:formatDecimal(moneyToCents(totals.totalExTax)+net,2),
    totalTax:formatDecimal(moneyToCents(totals.totalTax)+tax,2),
    totalInclTax:formatDecimal(moneyToCents(totals.totalInclTax)+net+tax,2)};
}
