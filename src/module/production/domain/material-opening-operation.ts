import type { WipMaterialOpeningProjection } from '../wip-material-opening/wip-material-opening.types';
import { materialRequirementForPieces, type DebitRule } from './of-material';

/** Reconcile a fully consumed opening with the completed operation evidenced at
 * cutover. No rule is inferred from the current routing or from a close quantity. */
export function openingOperation(
  facts: WipMaterialOpeningProjection[],
  purchase: { id: string; article_id: string | null; phase?: number | null; gamme_operation_id?: string | null },
  operations: { id: string }[], rule: DebitRule | null, quantity: number, owner: string | null,
) {
  const match = facts.filter(item => item.sourceRef === purchase.id);
  if (match.length !== 1 || !match[0].completed?.length || !rule || rule.form === 'SHEET'
      || !Number.isSafeInteger(quantity) || quantity <= 0
      || materialRequirementForPieces(rule, quantity) !== match[0].consumed) return null;
  const phases = match[0].completed.filter(entry =>
    operations.some(op => op.id === entry.operationId)
    && entry.articleId === purchase.article_id && entry.ownerClientId === owner
    && entry.unit.trim().toUpperCase() === rule.stockUnit.trim().toUpperCase()
    && (purchase.gamme_operation_id ? entry.sourceId === purchase.gamme_operation_id : entry.phase === purchase.phase));
  return phases.length === 1 ? phases[0].operationId : null;
}
