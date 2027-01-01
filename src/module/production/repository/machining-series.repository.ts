import { ACTIVE_SERIES_PAIRS } from "./machining-series.sql"
import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"
import type { CommonMachiningOperation } from "../domain/machining-group"

type Db = Pick<PoolClient, "query">

export async function assertSeriesEditable(tx: Db, operations: CommonMachiningOperation[]) {
  const installed = await tx.query(`SELECT 1 FROM pg_attribute WHERE attrelid='public.of_operations'::regclass
    AND attname='machining_series_leader_id' AND atttypid='uuid'::regtype AND NOT attisdropped`)
  if (!installed.rows.length)
    throw new HttpError(409,"MACHINING_SERIES_NOT_INSTALLED","Le mode série commune doit être installé sur cette base.")
  const ids = operations.flatMap(phase => [phase.base_operation_id, phase.additional_operation_id])
  const rows = await tx.query<{ started:boolean; booked:boolean }>(`
    SELECT (op.status<>'TODO' OR op.started_at IS NOT NULL OR op.ended_at IS NOT NULL
      OR EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.operation_id=op.id)
      OR EXISTS(SELECT 1 FROM public.of_time_logs t WHERE t.of_operation_id=op.id)
      OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id=op.id)) AS started,
      EXISTS(SELECT 1 FROM public.planning_events e WHERE e.of_operation_id=op.id
        AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS booked
      FROM public.of_operations op WHERE op.id=ANY($1::uuid[])`, [ids])
  if (rows.rows.length!==ids.length || rows.rows.some(row=>row.started))
    throw new HttpError(409,"MACHINING_SERIES_STARTED","La série doit être définie avant le premier pointage des phases communes.")
  if (rows.rows.some(row=>row.booked))
    throw new HttpError(409,"MACHINING_SERIES_BOOKED","Retirez les créneaux d’usinage concernés dans le planning avant de modifier la série.")
}

export async function linkSeriesOperations(tx:Db, operations: CommonMachiningOperation[], link:boolean) {
  const ids = operations.flatMap(o=>[o.base_operation_id,o.additional_operation_id])
  const leaders = operations.flatMap(o=>[o.base_operation_id,o.base_operation_id])
  const result = await tx.query(`
    UPDATE public.of_operations op SET machining_series_leader_id=CASE WHEN $3 THEN x.leader ELSE NULL END, updated_at=clock_timestamp()
    FROM unnest($1::uuid[],$2::uuid[]) AS x(id,leader)
    WHERE op.id=x.id AND op.status='TODO' AND op.started_at IS NULL
      AND op.machining_series_leader_id IS NOT DISTINCT FROM CASE WHEN $3 THEN NULL ELSE x.leader END
  `,[ids,leaders,link])
  if (result.rowCount!==ids.length) throw new HttpError(409,"MACHINING_GROUP_PREVIEW_CHANGED","Les phases d’usinage ont changé. Actualisez le dossier.")
}

/** The operator may open either OF. The physical clock is carried once, on the base operation. */
export type { SeriesPhase } from "../../planning/types/planning-central.types"
import type { SeriesPhase } from "../../planning/types/planning-central.types"

export async function readSeriesPhases(tx:Db, ofIds:number[]):Promise<SeriesPhase[]> {
  if (!ofIds.length) return []
  const enabled = await tx.query<{available:boolean}>(`SELECT to_regclass('public.production_machining_group_members') IS NOT NULL
    AND to_regclass('public.production_machining_groups') IS NOT NULL AS available`)
  if (!enabled.rows[0]?.available) return []
  return (await tx.query<SeriesPhase>(`
    SELECT g.id::text AS "groupId",pair->>'base_operation_id' AS leader,pair->>'additional_operation_id' AS follower,
      g.base_of_id::int AS "baseOfId",g.additional_of_id::int AS "additionalOfId",
      g.evidence->>'base_number' AS "baseNumber",g.evidence->>'additional_number' AS "additionalNumber",
      (g.evidence->>'base_quantity')::float8 AS "baseQuantity",(g.evidence->>'additional_quantity')::float8 AS "additionalQuantity",
      (pair->>'phase')::int AS phase,
      CASE WHEN g.evidence->>'mode'='SHARED_CYCLE' THEN jsonb_build_object(
        'blanks',(g.evidence #>> '{shared_blank,blanks}')::int,
        'base_per_blank',(g.evidence #>> '{shared_blank,base_per_blank}')::int,
        'additional_per_blank',(g.evidence #>> '{shared_blank,additional_per_blank}')::int) END AS "sharedBlank"
    ${ACTIVE_SERIES_PAIRS}
      AND g.id IN (SELECT m.group_id FROM public.production_machining_group_members m WHERE m.active AND m.of_id=ANY($1::bigint[]))
    ORDER BY g.id,(pair->>'phase')::int`,[ofIds])).rows
}

export function individualOperationConflict():never {
  throw new HttpError(409,"MACHINING_SERIES_REQUIRED","Cette phase est en série commune. Ouvrez la série pour pointer et répartir les quantités entre les deux OF.")
}

/** Expand the planning scope, never add these links to the scheduling DAG. */
export async function activeSeriesLinks(tx:Db):Promise<Array<{leader:string;follower:string}>> {
  const available = await tx.query<{available:boolean}>("SELECT to_regclass('public.production_machining_groups') IS NOT NULL AS available")
  if (!available.rows[0]?.available) return []
  return (await tx.query<{leader:string;follower:string}>(`
    SELECT 'op:'||(pair->>'base_operation_id') AS leader,'op:'||(pair->>'additional_operation_id') AS follower
    ${ACTIVE_SERIES_PAIRS}`)).rows
}

export async function guardIndividualPlanning(tx:Db, ...ids:Array<string|null|undefined>) {
  const selected = ids.filter(Boolean)
  if (!selected.length) return
  const result = await tx.query<{paired:boolean}>(`
    SELECT to_jsonb(op)->>'machining_series_leader_id' IS NOT NULL AS paired
    FROM public.of_operations op WHERE op.id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[selected])
  if (result.rows.some(row=>row.paired)) throw new HttpError(409,"MACHINING_SERIES_SHARED_SLOT",
    "Cette série partage un créneau. Modifiez le créneau dans le planning central des deux OF.")
}
