import pool from "../../../config/database"
import type { WorkshopMonitorQuery } from "../validators/production-execution.validators"
import { resumablePauseSql } from "./execution-pause.sql"
import { readWorkshopProgress } from "./workshop-progress.repository"

type State = "BLOCKED" | "REVIEW" | "RUNNING" | "PAUSED" | "FINISHED"
type MonitorRow = {
  key: string; orderId: number; number: string; article: string | null; orderTarget: number
  operationId: string | null; phase: number | null; designation: string | null; operationStatus: string | null
  workshop: string | null; station: string; stationName: string | null
  executionId: string | null; operator: string | null; activity: string | null
  started: string | null; ended: string | null; state: State
  cause: string | null; since: string | null; reason: string | null
  heldLot: { id: string; code: string } | null
  workers: { id: string; name: string; started: string; station: string | null }[]
  awaiting: number; rejected: number
}
type Result = {
  synchronizedAt: string; items: MonitorRow[]; total: number
  counts: Record<State,number>; workshops: string[]; stations: {id:string;label:string;workshop:string|null}[]
}

// Operational events only. The latest activity of a phase supplies its label.
// Every currently running operator remains reachable even with concurrent clocks.
// Time filters are applied to the displayed event, not to the underlying total.
const boardSql = `
WITH points AS (
  SELECT p.id,p.of_id,p.operation_id,p.start_ts,p.end_ts,p.status,p.rejected_at,p.rejection_reason,
    p.validated_at,p.machine_id,p.poste_id,c.label AS activity,c.criticality,
    COALESCE(NULLIF(trim(concat_ws(' ',u.name,u.surname)),''),u.username) AS operator,
    COALESCE((${resumablePauseSql}),false) AS paused,
    (p.rejected_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.production_pointages fix WHERE fix.corrects_pointage_id=p.id AND fix.status<>'CANCELLED'
    )) AS rejected
  FROM public.production_pointages p
  JOIN public.users u ON u.id=p.operator_user_id
  LEFT JOIN public.production_activity_categories c ON c.code=p.activity_code
  WHERE p.status IN ('RUNNING','DONE','CORRECTED')
    AND (p.status='RUNNING' OR p.rejected_at IS NOT NULL OR (p.status='DONE' AND p.validated_at IS NULL)
      OR p.start_ts>=COALESCE($4::date::timestamp AT TIME ZONE 'Europe/Paris', now()-interval '7 days'))
), ordered AS (
  SELECT p.*,
    row_number() OVER (PARTITION BY coalesce(p.operation_id,p.id) ORDER BY
      CASE WHEN p.status='RUNNING' AND p.criticality IN ('HIGH','CRITICAL') THEN 0
           WHEN p.status='RUNNING' THEN 1 WHEN p.paused THEN 2 WHEN p.rejected THEN 3 ELSE 4 END,
      p.start_ts DESC, p.id) AS position,
    count(*) FILTER(WHERE p.rejected) OVER w AS rejected_count,
    count(*) FILTER(WHERE p.status='DONE' AND p.rejected_at IS NULL AND p.validated_at IS NULL AND NOT p.paused) OVER w AS waiting_count
  FROM points p WINDOW w AS (PARTITION BY coalesce(p.operation_id,p.id))
), reservations AS (
  SELECT DISTINCT ON (n.operation_id) n.operation_id, l.id, l.lot_code, l.lot_status,
    (SELECT max(e.created_at) FROM public.stock_lot_event_log e
      WHERE e.lot_id=l.id AND e.event_type IN ('QUALITY_STATUS_CHANGED','QUALITY_MATERIAL_DECIDED')) AS since
  FROM public.stock_reservations r
  JOIN public.of_material_needs n ON n.id=r.material_need_id AND n.superseded_at IS NULL
  JOIN public.lots l ON l.id=r.lot_id
  WHERE r.status='ACTIVE' AND r.qty_reserved>r.qty_consumed AND (r.expires_at IS NULL OR r.expires_at>now())
    AND l.lot_status IN ('QUARANTAINE','EN_ATTENTE','BLOQUE','REJETE','REBUT')
  ORDER BY n.operation_id,l.id
), decisions AS (
  SELECT DISTINCT ON (object_type,object_id) object_type,object_id,decision,verdict,decided_at
  FROM public.quality_release_decision WHERE object_type IN ('OF','OF_OPERATION')
  ORDER BY object_type,object_id,decided_at DESC,created_at DESC,id DESC
), active_holds AS (
  SELECT object_type,object_id,decided_at FROM decisions WHERE decision IN ('HOLD','REJECT') OR verdict='NON_CONFORME'
), facts AS (
  SELECT COALESCE(op.id,p.id) AS key, o.id AS "orderId", o.numero AS number, pt.code_piece AS article,
    o.quantite_lancee AS "orderTarget", op.id AS "operationId", op.phase, op.designation, op.status AS "operationStatus",
    NULLIF(trim(m.workshop_zone),'') AS workshop,
    COALESCE('P:'||po.id::text,'M:'||m.id::text,'UNASSIGNED') AS station,
    COALESCE(po.label,m.name,po.code,m.code) AS "stationName", COALESCE(po.code,m.code) AS station_code,
    p.id AS "executionId",p.operator,p.activity,p.start_ts AS started,p.end_ts AS ended,
    COALESCE(p.waiting_count,0) AS awaiting, COALESCE(p.rejected_count,0) AS rejected,
    CASE WHEN p.rejected THEN left(p.rejection_reason,300) END AS reason,
    CASE WHEN l.id IS NOT NULL AND op.status<>'DONE'
      THEN jsonb_build_object('id',l.id,'code',l.lot_code) END AS "heldLot",
    CASE WHEN op.status='BLOCKED' THEN 'PHASE'
         WHEN op.status<>'DONE' AND (h.decided_at IS NOT NULL OR ho.decided_at IS NOT NULL) THEN 'QUALITY'
         WHEN op.status<>'DONE' AND l.id IS NOT NULL THEN l.lot_status
         WHEN q.pending>0 THEN 'CONTROL'
         WHEN q.rework>0 THEN 'REWORK'
         WHEN p.status='RUNNING' AND p.criticality IN ('HIGH','CRITICAL') THEN 'INCIDENT'
         WHEN p.status='RUNNING' AND (m.is_available IS FALSE OR m.status<>'ACTIVE') THEN 'MACHINE'
         WHEN p.rejected THEN 'REJECTED'
    END AS cause,
    CASE WHEN op.status='BLOCKED' THEN NULL
         WHEN op.status<>'DONE' AND (h.decided_at IS NOT NULL OR ho.decided_at IS NOT NULL) THEN least(h.decided_at,ho.decided_at)
         WHEN op.status<>'DONE' AND l.id IS NOT NULL THEN l.since
         WHEN q.pending>0 OR q.rework>0 THEN NULL
         WHEN p.status='RUNNING' AND p.criticality IN ('HIGH','CRITICAL') THEN p.start_ts
         WHEN p.status='RUNNING' AND (m.is_available IS FALSE OR m.status<>'ACTIVE') THEN NULL
         WHEN p.rejected THEN p.rejected_at
         WHEN p.paused THEN p.end_ts ELSE p.start_ts END AS since,
    CASE WHEN p.status='RUNNING' THEN 'RUNNING' WHEN p.paused THEN 'PAUSED'
         WHEN p.rejected_count>0 OR p.waiting_count>0 THEN 'REVIEW' ELSE 'FINISHED' END AS regular,
    COALESCE(p.start_ts,l.since,h.decided_at,ho.decided_at,op.updated_at) AS event_date,
    concat_ws(' ',o.numero,op.phase,op.designation,pt.code_piece,pt.designation,m.code,m.name,po.code,po.label,p.operator,l.lot_code) AS search
  FROM public.of_operations op
  FULL JOIN (SELECT * FROM ordered WHERE position=1) p ON p.operation_id=op.id AND p.of_id=op.of_id
  JOIN public.ordres_fabrication o ON o.id=COALESCE(op.of_id,p.of_id)
  LEFT JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
  LEFT JOIN public.postes po ON po.id=COALESCE(p.poste_id,CASE WHEN p.machine_id IS NULL THEN op.poste_id END)
  LEFT JOIN public.machines m ON m.id=COALESCE(p.machine_id,po.machine_id,op.machine_id)
  LEFT JOIN public.production_operation_quantities q ON q.operation_id=op.id
  LEFT JOIN reservations l ON l.operation_id=op.id
  LEFT JOIN active_holds h ON h.object_type='OF_OPERATION' AND h.object_id=op.id::text
  LEFT JOIN active_holds ho ON ho.object_type='OF' AND ho.object_id=o.id::text
  WHERE o.statut<>'ANNULE' AND op.status::text IS DISTINCT FROM 'CANCELLED'
    AND (op.revision_id IS NULL OR EXISTS(
      SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'
    ))
    AND (p.id IS NOT NULL OR (o.statut NOT IN ('TERMINE','CLOTURE') AND op.status<>'DONE'
      AND (op.status='BLOCKED' OR l.id IS NOT NULL OR h.decided_at IS NOT NULL OR ho.decided_at IS NOT NULL
           OR q.pending>0 OR q.rework>0)))
), other_workers AS (
  SELECT coalesce(a.operation_id,a.id) AS key, a.id, a.operator, a.start_ts,
    NULLIF(trim(m.workshop_zone),'') AS workshop,
    COALESCE('P:'||po.id::text,'M:'||m.id::text,'UNASSIGNED') AS station,
    COALESCE(po.label,m.name,po.code,m.code) AS "stationName",
    COALESCE(po.code,m.code) AS station_code
  FROM ordered a
  JOIN facts f ON f.key=coalesce(a.operation_id,a.id)
  LEFT JOIN public.postes po ON po.id=a.poste_id
  LEFT JOIN public.machines m ON m.id=COALESCE(a.machine_id,po.machine_id)
  WHERE a.status='RUNNING' AND a.position>1
), resources AS (
  SELECT key,workshop,station,"stationName",station_code FROM facts
  UNION ALL
  SELECT key,workshop,station,"stationName",station_code FROM other_workers
), options AS (
  SELECT station,workshop,coalesce(max("stationName"),'Poste non affecté') AS label,
    max(station_code) AS code
  FROM resources GROUP BY station,workshop
), dated AS (
  SELECT f.*, CASE WHEN cause IS NOT NULL THEN 'BLOCKED' ELSE regular END AS state
  FROM facts f WHERE ($4::date IS NULL OR event_date>=($4::date::timestamp AT TIME ZONE 'Europe/Paris'))
    AND ($5::date IS NULL OR event_date<(($5::date+1)::timestamp AT TIME ZONE 'Europe/Paris'))
    AND ($1::text IS NULL OR strpos(lower(search),lower($1))>0 OR EXISTS (
      SELECT 1 FROM other_workers w WHERE w.key=f.key AND
        strpos(lower(concat_ws(' ',w.operator,w.station_code,w."stationName")),lower($1))>0
    ))
), scoped AS (
  SELECT * FROM dated d WHERE ($2::text IS NULL AND $3::text IS NULL) OR EXISTS (
    SELECT 1 FROM resources r WHERE r.key=d.key AND ($2::text IS NULL OR r.workshop=$2)
      AND ($3::text IS NULL OR r.station=$3)
  )
), ranked AS (
  SELECT *, CASE state WHEN 'BLOCKED' THEN 0 WHEN 'PAUSED' THEN 1 WHEN 'RUNNING' THEN 2
    WHEN 'REVIEW' THEN 3 ELSE 4 END AS rank
  FROM scoped WHERE ($6::text IS NULL OR state=$6)
), page AS (
  SELECT * FROM ranked ORDER BY rank,
    CASE WHEN rank<=1 THEN since END ASC NULLS LAST,event_date DESC,key
  LIMIT $7 OFFSET $8
)
SELECT transaction_timestamp() AS "synchronizedAt",
  (SELECT count(*)::int FROM ranked) AS total,
  (SELECT jsonb_build_object(
    'BLOCKED',count(*) FILTER(WHERE state='BLOCKED'),'RUNNING',count(*) FILTER(WHERE state='RUNNING'),
    'PAUSED',count(*) FILTER(WHERE state='PAUSED'),'REVIEW',count(*) FILTER(WHERE state='REVIEW'),
    'FINISHED',count(*) FILTER(WHERE state='FINISHED')) FROM scoped) AS counts,
  ARRAY(SELECT DISTINCT workshop FROM resources WHERE workshop IS NOT NULL ORDER BY workshop) AS workshops,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',station,'label', CASE WHEN code IS NOT NULL AND code<>label
        THEN label || ' · ' || code ELSE label END,'workshop',workshop) ORDER BY label,station)
    FROM options),'[]') AS stations,
  COALESCE((SELECT jsonb_agg(
    (to_jsonb(page)-'station_code'-'rank'-'search'-'regular'-'event_date') ||
      jsonb_build_object('workers', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',a.operator,'started',a.start_ts,
          'station',COALESCE(po.label,m.name,po.code,m.code)) ORDER BY a.start_ts,a.id)
        FROM points a LEFT JOIN public.postes po ON po.id=a.poste_id
        LEFT JOIN public.machines m ON m.id=a.machine_id
        WHERE a.status='RUNNING' AND coalesce(a.operation_id,a.id)=page.key
      ),'[]'))
    ORDER BY rank, CASE WHEN rank<=1 THEN since END ASC NULLS LAST,event_date DESC,key
  ) FROM page),'[]') AS items`

export async function repoWorkshopMonitor(query: WorkshopMonitorQuery) {
  const tx = await pool.connect()
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const { rows } = await tx.query<Result>(boardSql, [
      query.q || null, query.workshop ?? null, query.station ?? null,
      query.date_from ?? null,query.date_to ?? null,query.state ?? null,
      query.pageSize,(query.page-1)*query.pageSize,
    ])
    const board = rows[0]
    const quantities = await readWorkshopProgress(tx,board.items.map(row => row.orderId))
    await tx.query("COMMIT")
    return {
      ...board, page:query.page, pageSize:query.pageSize,
      items: board.items.map(row => ({...row, quantities:row.operationId ? quantities.get(row.operationId) ?? null : null})),
    }
  } catch (error) {
    await tx.query("ROLLBACK").catch(()=>undefined)
    throw error
  } finally { tx.release() }
}
