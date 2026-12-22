import type { SubcontractFlow } from './subcontract-flow.types';

/** Completion is a historical execution fact, not an entitlement to stock.
 * Partial returns and unresolved losses must not look like finished treatment.
 * Availability is still evaluated against current Quality on every transfer. */
export function completedSubcontractEvidence(target: number, flows: SubcontractFlow[], allowHistoricalSort = false) {
  if (!Number.isFinite(target) || target <= 0 || !flows.length) return null;
  const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-8;
  const units = new Set(flows.map(f => f.unit.trim().toUpperCase()));
  if (units.size !== 1 || !units.has('U')) return null;
  if (flows.some(f => f.status !== 'CLOSED' || !close(f.custody, 0) || (f.lost ?? 0) < 0 || !close(f.issued, f.returned + (f.lost ?? 0)))) return null;
  if (!close(flows.reduce((sum, f) => sum + f.issued, 0), target)) return null;
  const returns = flows.flatMap(f => f.returns);
  if (!returns.length || new Set(returns.map(r => r.id)).size !== returns.length) return null;
  const finished = returns.some(r => (r.stockedAsOutput ?? 0) > 0);
  for (const f of flows) {
    if (!close(f.returns.reduce((sum, r) => sum + r.quantity, 0), f.returned)) return null;
    if (!close(f.returns.reduce((sum, r) => sum + r.released, 0), f.released)) return null;
    if (!close(f.transferred, finished ? 0 : f.released)) return null;
    if (f.returns.some(r => !r.receiptLineId || r.packageId !== f.packageId || r.operationId !== f.operationId ||
      r.blockers.length || r.quantity <= 0 || r.released < 0 || (r.isolated ?? 0) < 0 ||
      !close(r.quantity, r.released + (r.isolated ?? 0)) ||
      !close(r.transferred, finished ? 0 : r.released) ||
      !close(r.stockedAsOutput ?? 0, finished ? r.released : 0))) return null;
  }
  const lost = flows.reduce((sum, f) => sum + (f.lost ?? 0), 0);
  const isolated = returns.reduce((sum, r) => sum + (r.isolated ?? 0), 0);
  const good = returns.reduce((sum, r) => sum + r.released, 0);
  if (!allowHistoricalSort && (isolated > 0 || returns.some(r => r.nonconformingInspection) || !close(good + lost, target))) return null;
  if ((lost > 0 && isolated > 0) || !close(good + isolated + lost, target)) return null;
  return { ...(lost > 0 ? { lostQuantity: lost } : {}), quantity: good, unit: 'U', packageIds: flows.map(f => f.packageId),
    ...(isolated > 0 ? { completionKind: 'SORTED_RETURN_V1', isolatedQuantity: isolated, receivedQuantity: target } : {}),
    returns: returns.map(r => ({originId:r.id, receiptLineId:r.receiptLineId, lotId:r.lotId,
      quantity:r.quantity, released:r.released, transferred:r.transferred,
      ...(r.isolated ? { isolated: r.isolated } : {}),
      ...(r.stockedAsOutput ? { stockedAsOutput: r.stockedAsOutput } : {})})),
    departedAt: flows.map(f => f.departedAt).filter((d):d is string => d !== null).sort()[0] ?? null };
}
