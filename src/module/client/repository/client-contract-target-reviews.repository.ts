import type { PoolClient } from 'pg';
import type { prepareContractReplenishmentWithIntents } from '../domain/client-contract-replenishment-intent-preparation';
import type { ReplenishmentTargetReview } from '../types/client-contract-replenishment.types';

type Preparation = ReturnType<typeof prepareContractReplenishmentWithIntents>;

/** Publish the allocator's own decision, never a new allocation. An intention
 * can span contracts, but only roots of this contract may be identified. */
export async function readReplenishmentTargetReviews(
  tx: Pick<PoolClient, 'query'>,
  preparation: Preparation,
): Promise<ReplenishmentTargetReview[]> {
  const { report, intent_context, current_contract_intent_allocations } = preparation;
  const late = current_contract_intent_allocations.filter(a => a.target_review_required);
  if (!late.length) return [];
  const roots = await tx.query<{ id: string; of_id: number; number: string }>(
    `SELECT root.id::text, o.id::float8 AS of_id, o.numero AS number
       FROM public.client_contract_replenishment_roots root
       JOIN public.ordres_fabrication o ON o.id = root.root_of_id
       WHERE root.contract_id = $1::uuid AND root.id = ANY($2::uuid[])`,
    [report.contract_id, [...new Set(late.map(a => a.intent_id))]],
  );
  const byId = new Map(roots.rows.map(r => [r.id, r]));
  const intents = new Map(intent_context.intents.map(i => [i.id, i]));
  const demands = new Map(report.demands.map(d => [d.id, d]));
  const codes = new Map(report.lines.map(l => [l.contract_line_id, l.article.code]));
  return late.map(a => {
    const intent = intents.get(a.intent_id);
    const demand = demands.get(a.demand_id);
    const code = demand?.contract_line_id && codes.get(demand.contract_line_id);
    if (!intent || !demand || !code || demand.contract_id !== report.contract_id) {
      throw new Error('CONTRACT_REPLENISHMENT_INCONSISTENT_TARGET_REVIEW');
    }
    const root = byId.get(intent.id);
    return {
      article_code: code, unit: demand.unit, quantity: a.quantity, kind: demand.kind,
      demand_target_date: demand.target_date, due_date: demand.due_date,
      of_target_date: intent.target_date, of_number: root?.number ?? null,
      of_id: root && Number.isSafeInteger(root.of_id) ? root.of_id : null,
    };
  });
}
