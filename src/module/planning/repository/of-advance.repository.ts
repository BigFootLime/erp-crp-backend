import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { HttpError } from '../../../utils/httpError';
import { planningOwner } from '../../production/repository/machining-series.sql';
import { subcontractOperationSql } from '../../subcontract/subcontract-operation.sql';
import { readPlanningEligibleOfIds } from './planning-of-eligibility.repository';
import { readClientContractCoverageTx } from '../../client/services/client-contract-coverage.service';
import { readReplenishmentProducerIntents } from '../../client/repository/client-contract-replenishment-intents.repository';
import { prepareContractReplenishmentWithIntents } from '../../client/domain/client-contract-replenishment-intent-preparation';

type Tx = Pick<PoolClient, 'query'>;
type Scope = { ofId?: number; search?: string; page: number };
type Row = {
  root_id: string; client_id: string; contract_id: string; event_id: string;
  of_id: string; number: string; reference: string; target: string; original: string;
  start_month: string; months: number; quantity: string; started: boolean; total: number; draft: boolean;
  committed: Date | null; on_time: boolean; passed: boolean; shared: boolean;
};

const PAGE_SIZE = 25;
// Read only the latest saved preparation of a current, active contract. A
// proposal points to a root from a previous plan, never the newly suggested lot.
// Unidentified historical lines need a fresh preparation before being actionable.
export const OF_ADVANCE_SQL = `
WITH active AS (
  SELECT p.contract_id,c.client_id,p.start_month,p.months,e.id AS event_id,
         e.result_payload #> '{plan,target_reviews}' AS warnings
    FROM public.client_contract_replenishment_plans p
    JOIN public.client_contracts c ON c.id=p.contract_id AND c.version=p.contract_version AND c.status='ACTIVE'
    JOIN LATERAL (
      SELECT ev.id,ev.result_payload FROM public.client_contract_replenishment_events ev
       WHERE ev.plan_id=p.id AND ev.contract_id=p.contract_id
       ORDER BY ev.created_at DESC,ev.id DESC LIMIT 1
    ) e ON true
    WHERE p.status='CURRENT' AND ($1::bigint IS NULL OR EXISTS(
      SELECT 1 FROM public.client_contract_replenishment_roots r
       WHERE r.contract_id=p.contract_id AND r.root_of_id=$1::bigint))
), grouped AS (
  SELECT a.event_id,a.contract_id,a.client_id,a.start_month,a.months,review->>'of_id' AS of_id,
         min(review->>'demand_target_date') AS target
    FROM active a CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(a.warnings)='array' THEN a.warnings ELSE '[]'::jsonb END
    ) AS warnings(review)
    WHERE review->>'of_id' IS NOT NULL AND review->>'of_number' IS NOT NULL
      AND review->>'demand_target_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    GROUP BY a.event_id,a.contract_id,a.client_id,a.start_month,a.months,review->>'of_id'
), candidates AS (
  SELECT g.event_id::text,g.contract_id::text,g.client_id,to_char(g.start_month,'YYYY-MM') AS start_month,g.months,
         r.id::text AS root_id,o.id::text AS of_id,o.numero AS number,pt.code_piece AS reference,
         o.quantite_lancee::text AS quantity,r.target_date::text AS original,g.target,
         (g.target::date+1)::timestamp AT TIME ZONE 'Europe/Paris' AS deadline,
         ops.committed,ops.total,(o.statut::text IN ('EN_COURS','EN_PAUSE') OR COALESCE(ops.started,false)) AS started,
         ops.shared,o.statut::text='BROUILLON' AS draft
    FROM grouped g
    JOIN public.client_contract_replenishment_roots r ON r.contract_id=g.contract_id AND r.root_of_id::text=g.of_id
    JOIN public.ordres_fabrication o ON o.id=r.root_of_id AND o.client_id=g.client_id AND o.article_id=r.article_id
    JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS total,
             bool_or(op.status::text IN ('DONE','RUNNING') OR op.started_at IS NOT NULL) AS started,
             bool_or((to_jsonb(op)->>'machining_series_leader_id') IS NOT NULL) AS shared,
             CASE WHEN bool_and(link.finish IS NOT NULL) THEN max(link.finish) END AS committed
        FROM public.of_operations op
        LEFT JOIN public.planning_tasks t ON t.operation_id=op.id
        LEFT JOIN LATERAL (
          SELECT max(e.end_ts) AS finish FROM public.planning_events e
           WHERE e.of_operation_id=${planningOwner('op')} AND e.archived_at IS NULL AND e.status<>'CANCELLED'
        ) reserved ON true
        CROSS JOIN LATERAL (SELECT COALESCE(op.ended_at,reserved.finish,
          CASE WHEN t.committed_start IS NOT NULL AND ${subcontractOperationSql('op','o')}
            THEN t.committed_end END) AS finish) link
       WHERE op.of_id=o.id AND op.status::text<>'CANCELLED'
         AND (op.revision_id IS NULL OR EXISTS(
           SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
    ) ops
    WHERE o.statut::text NOT IN ('ANNULE','TERMINE','CLOTURE')
      AND o.commande_ligne_id IS NULL AND o.commande_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.production_consolidation_allocations share
        WHERE share.source_of_id=o.id AND share.state='ACTIVE')
      AND g.target::date < r.target_date AND ($1::bigint IS NULL OR o.id=$1::bigint)
      AND ($2::text IS NULL OR strpos(lower(o.numero),lower($2))>0 OR strpos(lower(pt.code_piece),lower($2))>0)
)
SELECT *,COALESCE(committed<=deadline,false) AS on_time,deadline<=now() AS passed FROM candidates
 WHERE $1::bigint IS NOT NULL OR committed IS NULL OR committed>deadline
 ORDER BY target,of_id::bigint LIMIT 26 OFFSET $3`;

function project(row: Row, eligible: Set<string>) {
  const ofId = Number(row.of_id);
  if (!Number.isSafeInteger(ofId) || ofId < 1) throw staleAdvance();
  const status = row.on_time ? 'ON_TIME' : row.started || row.shared ? 'PROTECTED'
    : !eligible.has(row.of_id) ? 'PREPARE' : row.passed ? 'EXPIRED' : 'OPEN';
  const committedEnd = row.committed ? new Date(row.committed).toISOString() : null;
  const token = createHash('sha256').update(JSON.stringify([
    row.event_id, row.root_id, ofId, row.number, row.target, committedEnd, row.total, row.quantity, status,
  ])).digest('hex');
  // No order, forecast, contract, sales quantity, party or price information.
  return { ofId, ofNumber: row.number, reference: row.reference, quantity: Number(row.quantity), draft: row.draft,
    targetDay: row.target, initialDay: row.original, committedEnd, status, token };
}

async function candidates(tx: Tx, scope: Scope) {
  const rows = (await tx.query<Row>(OF_ADVANCE_SQL, [
    scope.ofId ?? null, scope.search || null, (scope.page-1)*PAGE_SIZE,
  ])).rows;
  const visible = rows.slice(0, PAGE_SIZE);
  const ready = visible.length ? await readPlanningEligibleOfIds(tx, visible.map(row => Number(row.of_id))) : [];
  const eligible = new Set(ready);
  return { items: visible.map(row => project(row, eligible)), rows: visible, hasMore: rows.length > PAGE_SIZE };
}

export async function listOfAdvances(tx: Tx, scope: Scope) {
  const { items, hasMore } = await candidates(tx, scope);
  return { items, hasMore };
}

export function staleAdvance() {
  return new HttpError(409, 'OF_ADVANCE_OBSOLETE',
    'Cette proposition a changé ou n’est plus nécessaire. Actualisez le planning et faites recalculer la préparation si besoin.');
}

export type AdvanceIdentity = { ofId: number; token: string };

/** Check the current shared allocation, including competing contracts and
 * received or cancelled roots. Only the matching OF and day may be proposed.
 * The check deliberately tolerates unrelated planning revision changes since
 * contract preparation. The preview itself uses the central revision. */
export async function confirmAdvanceNeed(tx: Tx, request: AdvanceIdentity) {
  const { items, rows } = await candidates(tx, { ofId: request.ofId, page: 1 });
  const row = rows[0], candidate = items[0];
  if (rows.length !== 1 || candidate.ofId !== request.ofId || candidate.token !== request.token) throw staleAdvance();
  if (candidate.status !== 'OPEN') throw new HttpError(409, 'OF_ADVANCE_NOT_OPEN',
    candidate.status === 'PREPARE' ? 'Terminez la préparation de cet OF existant avant de le planifier.'
      : 'Cet OF est déjà à temps ou ne peut plus être avancé dans cette vue.');
  try {
    const current = await readClientContractCoverageTx(tx, row.client_id, row.contract_id, {
      start_month: row.start_month, months: row.months,
    });
    const intents = await readReplenishmentProducerIntents(tx,
      current.contract.lines.map(line => line.proposed_article!.article_id), current.allSources);
    const prepared = prepareContractReplenishmentWithIntents({ ...current, today: current.clock.today, intents });
    const demands = new Map(current.report.demands.map(d => [d.id,d.target_date]));
    const targets = prepared.current_contract_intent_allocations
      .filter(a => a.intent_id === row.root_id && a.target_review_required)
      .map(a => demands.get(a.demand_id)).sort();
    if (targets[0] !== candidate.targetDay) throw staleAdvance();
    return { ...candidate, count: row.total };
  } catch (error) {
    // A planning-only account may not see the commercial reason or references.
    if (error instanceof HttpError) throw staleAdvance();
    throw error;
  }
}
