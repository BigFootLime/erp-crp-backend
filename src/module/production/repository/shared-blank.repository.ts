import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"
import type { CommonMachiningOperation } from "../domain/machining-group"
import { sharedCapacity, type BlankOrigin, type BlankRun, type SharedBlank } from "../domain/shared-blank"
import { machiningGroupingInstalled } from "./machining-group-guards.repository"
import { assertSeriesEditable, linkSeriesOperations } from "./machining-series.repository"

type Db = Pick<PoolClient, "query">

export type SharedBlankLink = BlankOrigin & {
  additional_of_id: number
  additional_number: string
  additional_quantity: number
  base_quantity: number
}

type Feed = {
  source_current: boolean
  follower_current: boolean
  follower: string | null
  joint: boolean
  source_done: boolean
  source_good: number
  released: number
  source_label: string
  source_phase: number
  follower_type: string | null
  follower_program: string | null
  follower_family: string | null
  source_family: string | null
}

/** One physical source, never a second material reservation. The persisted
 * link owns both OFs. Transfers are always read from the original debit. */
export async function readSharedLink(tx: Db, ofId: number) {
  if (!await machiningGroupingInstalled(tx)) return null
  const { rows } = await tx.query<SharedBlankLink>(`
    SELECT g.id::text AS group_id,g.base_of_id::int,g.additional_of_id::int,
      g.evidence->>'mode' AS mode,g.evidence->'shared_blank' AS shared_blank,
      g.evidence->>'base_number' AS base_number,g.evidence->>'additional_number' AS additional_number,
      (g.evidence->>'base_quantity')::float8 AS base_quantity,(g.evidence->>'additional_quantity')::float8 AS additional_quantity
    FROM public.production_machining_group_members m
    JOIN public.production_machining_groups g ON g.id=m.group_id AND g.unlinked_at IS NULL
    WHERE m.of_id=$1 AND m.active AND g.evidence->>'mode' IN ('SHARED_CYCLE','SEPARATE_RUNS')`, [ofId])
  return rows[0] ?? null
}

export async function readSharedBlankState(tx: Db, workId: number) {
  const source = await readSharedLink(tx, workId)
  const feed = source ? await readSharedFeed(tx, source) : null
  const valid = !!source && !!feed?.source_current && feed.follower_current &&
    (source.mode !== "SHARED_CYCLE" || !!feed.joint)
  return { source, feed, valid }
}

export async function readSharedBlankSummary(tx: Db, workId: number) {
  const { source, feed, valid } = await readSharedBlankState(tx, workId)
  const isPrimary = workId === source?.base_of_id
  return source ? {
    sourceOf: source.base_of_id, sourceNumber: source.base_number,
    peerOf: isPrimary ? source.additional_of_id : source.base_of_id,
    peerNumber: isPrimary ? source.additional_number : source.base_number,
    joint: source.mode === "SHARED_CYCLE",
    valid,
    blanks: source.shared_blank.blanks,
    perBlank: isPrimary ? source.shared_blank.base_per_blank : source.shared_blank.additional_per_blank,
    released: feed ? sharedCapacity({ blanks: source.shared_blank.blanks, additional_per_blank: 1 },
      feed.source_good, feed.released) : 0,
  } : undefined
}

export function blankOrigin(link: SharedBlankLink): BlankOrigin {
  const { group_id, base_of_id, base_number, mode, shared_blank } = link
  return { group_id, base_of_id, base_number, mode, shared_blank }
}

export function sharedMode(mode?: string): mode is BlankRun {
  return mode === "SHARED_CYCLE" || mode === "SEPARATE_RUNS"
}

export async function readSharedFeed(tx: Db, link: SharedBlankLink) {
  const rule = link.shared_blank
  const { rows: [feed] } = await tx.query<Feed>(`
    SELECT a.statut::text<>'ANNULE' AND a.technical_readiness='VALIDATED'
      AND a.quantite_lancee=$5 AND b.quantite_lancee=$6 AND a.client_id=b.client_id
      AND cut.status::text<>'CANCELLED' AND leader.status::text<>'CANCELLED'
      AND (cut.revision_id IS NULL OR cr.statut='ACTIVE')
      AND (leader.revision_id IS NULL OR lr.statut='ACTIVE')
      AND EXISTS(SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=a.id AND v.invalidated_at IS NULL)
      AND EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.operation_id=cut.id AND n.of_id=a.id
        AND n.superseded_at IS NULL AND n.need_kind='MATIERE' AND n.debit_rule=$7::jsonb) AS source_current,
      b.statut::text<>'ANNULE' AND b.technical_readiness='VALIDATED' AND child.id IS NOT NULL
      AND b.technical_snapshot #>> '{preparation_evidence,shared_blank_from,group_id}'=$8
      AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=b.id AND op.conversion_input_qty IS NOT NULL
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')))
      AND NOT EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.of_id=b.id
        AND n.superseded_at IS NULL AND n.need_kind='MATIERE') AS follower_current,
      child.id::text AS follower,child.machining_series_leader_id=leader.id AND leader.machining_series_leader_id=leader.id AS joint,
      cut.status='DONE' AS source_done,COALESCE(q.good,0)::float8 AS source_good,
      COALESCE((SELECT sum(t.released_quantity) FROM public.production_transfer_batches t
        JOIN public.production_material_debits d ON d.id=t.material_debit_id AND d.of_id=a.id
        WHERE t.operation_id=cut.id AND t.successor_operation_id=leader.id AND d.operation_id=cut.id
        AND d.compensates_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.production_material_debits c WHERE c.compensates_id=d.id)),0)::float8 AS released,
      leader.designation AS source_label,leader.phase AS source_phase,
      fb.value->>'type_operation' AS follower_type,fb.value->>'numero_programme' AS follower_program,
      fb.value->>'machine_family_code' AS follower_family,fa.value->>'machine_family_code' AS source_family
    FROM public.ordres_fabrication a JOIN public.ordres_fabrication b ON b.id=$2
    JOIN public.of_operations cut ON cut.of_id=a.id AND cut.id=$3::uuid
    JOIN public.of_operations leader ON leader.of_id=a.id AND leader.id=$4::uuid
    LEFT JOIN public.of_revisions cr ON cr.id=cut.revision_id
    LEFT JOIN public.of_revisions lr ON lr.id=leader.revision_id
    LEFT JOIN public.production_operation_quantities q ON q.operation_id=cut.id
    LEFT JOIN LATERAL (
      SELECT op.* FROM public.of_operations op WHERE op.of_id=b.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      ORDER BY op.phase,op.id LIMIT 1
    ) child ON true
    LEFT JOIN LATERAL jsonb_array_elements(a.technical_snapshot->'operations') fa ON fa.value->>'phase'=leader.phase::text
    LEFT JOIN LATERAL jsonb_array_elements(b.technical_snapshot->'operations') fb ON fb.value->>'phase'=child.phase::text
    WHERE a.id=$1`,
    [link.base_of_id,link.additional_of_id,rule.source_cut,rule.source_operation,link.base_quantity,
      link.additional_quantity,rule.source_rule,link.group_id])
  return feed ?? null
}

export function sharedOperation(rule: SharedBlank, feed: Feed): CommonMachiningOperation {
  if (!feed.follower) throw new HttpError(409, "SHARED_BLANK_ROUTE_MISSING", "Terminez la gamme du second OF avant de démarrer.")
  return { base_operation_id: rule.source_operation, additional_operation_id: feed.follower,
    phase: feed.source_phase, label: feed.source_label, base_operation_finished: false }
}

export async function registerSharedOperation(tx: Db, ofId: number) {
  const link = await readSharedLink(tx, ofId)
  if (!link || link.additional_of_id !== ofId) return
  const feed = await readSharedFeed(tx, link)
  if (!feed?.source_current || !feed.follower_current || !["FRAISAGE","TOURNAGE","REPRISE"].includes(feed.follower_type ?? ""))
    throw new HttpError(409,"SHARED_BLANK_INVALID_ROUTE","Vérifiez la découpe du premier OF et la première phase d’usinage du second.")
  if (link.mode !== "SHARED_CYCLE") return
  const rule = link.shared_blank
  if (feed.follower_type !== rule.source_type || !rule.source_program?.trim()
      || feed.follower_program?.trim() !== rule.source_program.trim() || feed.follower_family !== feed.source_family)
    throw new HttpError(409,"SHARED_BLANK_MACHINE_MISMATCH","Pour un seul cycle, choisissez le même usinage, la même famille de machines et le même programme sur les deux OF.")
  if (feed.joint) return
  const operation = sharedOperation(rule, feed)
  await assertSeriesEditable(tx, [operation])
  await linkSeriesOperations(tx, [operation], true)
}

/** Separate machine runs share the cut as their predecessor. The common
 * cycle already receives that edge through its clock owner. */
export async function independentBlankEdges(tx: Db) {
  if (!await machiningGroupingInstalled(tx)) return []
  return (await tx.query<{predecessor:string; successor:string; quantity:number; released:number}>(`
    SELECT cut.id::text AS predecessor,child.id::text AS successor,
      (g.evidence #>> '{shared_blank,blanks}')::float8 AS quantity,
      COALESCE((SELECT sum(t.released_quantity) FROM public.production_transfer_batches t
        WHERE t.operation_id=cut.id AND t.successor_operation_id=(g.evidence #>> '{shared_blank,source_operation}')::uuid
          AND t.material_debit_id IS NOT NULL),0)::float8 AS released
    FROM public.production_machining_groups g
    JOIN public.of_operations cut ON cut.of_id=g.base_of_id AND cut.id=(g.evidence #>> '{shared_blank,source_cut}')::uuid
    JOIN public.ordres_fabrication f ON f.id=g.additional_of_id AND f.statut::text<>'ANNULE'
    JOIN LATERAL (
      SELECT op.id FROM public.of_operations op WHERE op.of_id=f.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      ORDER BY op.phase,op.id LIMIT 1
    ) child ON true
    WHERE g.unlinked_at IS NULL AND g.evidence->>'mode'='SEPARATE_RUNS'
      AND f.technical_snapshot #>> '{preparation_evidence,shared_blank_from,group_id}'=g.id::text`)).rows
}

/** A filtered planning window may only contain the first cut. Expose a
 * partner only after a real slot has been placed on its current route. */
export async function plannedBlankPartners(tx: Db, ids: number[]) {
  const result = new Map<number, { id: number; number: string }>()
  if (!ids.length || !await machiningGroupingInstalled(tx)) return result
  const { rows } = await tx.query<{ visible: number; id: number; number: string }>(`
    SELECT m.of_id::int AS visible,peer.id::int AS id,peer.numero AS number
    FROM public.production_machining_group_members m
    JOIN public.production_machining_groups g ON g.id=m.group_id AND g.unlinked_at IS NULL
      AND g.evidence->>'mode' IN ('SHARED_CYCLE','SEPARATE_RUNS')
    JOIN public.ordres_fabrication peer ON peer.id=CASE WHEN m.of_id=g.base_of_id THEN g.additional_of_id ELSE g.base_of_id END
    WHERE m.active AND m.of_id=ANY($1::bigint[]) AND peer.statut::text NOT IN ('ANNULE','TERMINE','CLOTURE')
      AND peer.technical_readiness='VALIDATED'
      AND EXISTS (
        SELECT 1 FROM public.of_operations op
        JOIN public.planning_events e ON e.of_operation_id=COALESCE((to_jsonb(op)->>'machining_series_leader_id')::uuid,op.id)
          AND e.archived_at IS NULL AND e.status<>'CANCELLED'
        WHERE op.of_id=peer.id AND (op.revision_id IS NULL OR EXISTS(
          SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'
        ))
      )`, [ids])
  for (const { visible, id, number } of rows) result.set(visible, { id, number })
  return result
}

export async function assertSharedReturnable(tx: Db, ofId: number) {
  const link = await readSharedLink(tx, ofId)
  if (!link || link.base_of_id !== ofId) return
  const active = (await tx.query(`SELECT 1 FROM public.of_operations o WHERE o.of_id=$1 AND o.status::text<>'CANCELLED'
    AND (o.status<>'TODO' OR o.started_at IS NOT NULL OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id=o.id))
    LIMIT 1`,[link.additional_of_id])).rowCount
  if (active) throw new HttpError(409,"SHARED_BLANK_ALREADY_USED",
    `Des bruts sont déjà utilisés par ${link.additional_number}. Vérifiez les deux OF avant de corriger le débit.`)
}
