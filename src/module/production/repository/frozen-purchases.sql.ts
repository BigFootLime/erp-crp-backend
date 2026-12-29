/**
 * Mirrors frozenPreparationCollections. In a signed historical snapshot (in
 * particular at cutover) the purchases can still be in the root "achats".
 * Explicit [] has priority. SQL NULL means neither collection is available,
 * so only readers that already support drafts may fall back to their PT.
 */
export function frozenPurchasesSql(order: 'o' | 'fab') {
  const snapshot = `${order}.technical_snapshot`;
  const prepared = `${snapshot}->'preparation_evidence'->'purchases'`;
  return `CASE
    WHEN jsonb_typeof(${prepared}) = 'array' THEN ${prepared}
    WHEN ${order}.technical_snapshot_sha256 IS NOT NULL AND jsonb_typeof(${snapshot}->'achats') = 'array'
      THEN ${snapshot}->'achats'
    END`;
}
