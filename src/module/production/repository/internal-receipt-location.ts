/** Keep the same customer identity as the technical piece detail. "CRP" is a
 * destination for a company's own product, never a substitute for missing data. */
export const receiptPieceIdentitySql = `
  COALESCE(NULLIF(btrim(piece_client.client_code), ''), NULLIF(btrim(pt.code_client), '')) AS client_code,
  (pt.commercial_scope = 'CRP' AND pt.client_id IS NULL) AS own_product`;

export function internalReceiptLocation(row: {
  order_type: string | null;
  client_code: string | null;
  own_product: boolean | null;
}): string | null {
  if (row.order_type !== "INTERNE") return null;
  if (row.own_product === true) return "CRP";
  const code = row.client_code?.trim();
  return code && code.toUpperCase() !== "CRP" ? code : null;
}
