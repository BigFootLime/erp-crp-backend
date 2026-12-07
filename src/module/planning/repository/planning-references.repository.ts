import { INDEPENDENT_OF_SQL } from "../../production/repository/independent-of.sql";
import { subcontractOperationSql } from "../../subcontract/subcontract-operation.sql";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import type { PlanningReferenceOfListQuery, PlanningReferenceClientQuery } from "../validators/planning-references.validators";
import { PLANNED_OPERATION_DURATION_MINUTES_SQL } from "../../production/domain/planned-operation-duration";
import { readPlanningEligibleOfIds } from "./planning-of-eligibility.repository";
import { committedOperationSql } from "./committed-operation.sql";
import { CLIENT_CODE_ORDER_SQL, CLIENT_CODE_SQL } from "../../client/repository/client-code.sql";

/** Minimal planning lookup, without customer contacts, prices or editing rights. */
export async function repoListPlanningReferenceClients(query: PlanningReferenceClientQuery) {
  const result = await pool.query<{ client_id: string; client_code: string | null; company_name: string }>(`
    SELECT c.client_id, c.company_name, ${CLIENT_CODE_SQL} AS client_code FROM public.clients c
    WHERE ($1::text IS NULL OR c.company_name ILIKE '%'||$1||'%'
      OR c.client_id ILIKE '%'||$1||'%' OR ${CLIENT_CODE_SQL} ILIKE '%'||$1||'%')
    ORDER BY ${CLIENT_CODE_ORDER_SQL} LIMIT $2::int`, [query.q || null, query.limit + 1]);
  return { items: result.rows.slice(0, query.limit), hasMore: result.rows.length > query.limit };
}

export type PlanningOfListItem = {
  id: number; numero: string; affaire_id: number | null; commande_id: number | null; parent_of_id: number | null; root_of_id: number | null; generation_batch_id: string | null; generation_level: number; source_bom_line_id: string | null; structure_path: string | null; quantity_per_parent: number; quantity_cumulative: number; client_id: string | null; client_company_name: string | null;
  piece_technique_id: string; piece_code: string; piece_designation: string;
  quantite_lancee: number; quantite_bonne: number; quantite_rebut: number;
  statut: string; priority: string; date_lancement_prevue: string | null; date_fin_prevue: string | null;
  updated_at: string; total_ops: number; done_ops: number; planned_ops?: number;
};
export type PlanningOfOperation = {
  id: string; phase: number; designation: string; poste_id: string | null; poste_code: string | null;
  poste_label: string | null; machine_id: string | null; machine_code: string | null; machine_name: string | null;
  planned_duration_minutes: number; status: string; started_at: string | null; ended_at: string | null; updated_at: string;
  is_current: boolean;
  committed: { start: string; end: string } | null;
};
export type PlanningOfDetail = PlanningOfListItem & {
  piece_technique_version_id: string | null;
  technical_readiness: string; date_lancement_reelle: string | null; date_fin_reelle: string | null;
  operations: PlanningOfOperation[];
};

function mapList(row: Omit<PlanningOfListItem, "id" | "quantite_lancee" | "quantite_bonne" | "quantite_rebut" | "total_ops" | "done_ops"> & {
  id: string; affaire_id: number | null; commande_id: number | null; parent_of_id: number | null; root_of_id: number | null; generation_batch_id: string | null; generation_level: number; source_bom_line_id: string | null; structure_path: string | null; quantity_per_parent: number; quantity_cumulative: number; quantite_lancee: number; quantite_bonne: number; quantite_rebut: number; total_ops: number; done_ops: number;
}): PlanningOfListItem {
  return { ...row, id: Number(row.id), affaire_id: row.affaire_id === null ? null : Number(row.affaire_id), commande_id: row.commande_id === null ? null : Number(row.commande_id), parent_of_id: row.parent_of_id === null ? null : Number(row.parent_of_id), root_of_id: row.root_of_id === null ? null : Number(row.root_of_id), generation_level: Number(row.generation_level), quantity_per_parent: Number(row.quantity_per_parent), quantity_cumulative: Number(row.quantity_cumulative), quantite_lancee: Number(row.quantite_lancee), quantite_bonne: Number(row.quantite_bonne),
    quantite_rebut: Number(row.quantite_rebut), total_ops: Number(row.total_ops), done_ops: Number(row.done_ops) };
}

export async function repoListPlanningReferenceOfs(query: PlanningReferenceOfListQuery): Promise<{ items: PlanningOfListItem[]; total: number }> {
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (value: unknown) => { values.push(value); return '$' + values.length; };
  where.push(`o.id=ANY(${push(await readPlanningEligibleOfIds(pool))}::bigint[])`);
  if (query.q) {
    const p = push('%' + query.q + '%');
    where.push(`(o.numero ILIKE ${p} OR pt.code_piece ILIKE ${p} OR pt.designation ILIKE ${p} OR COALESCE(c.company_name, '') ILIKE ${p})`);
  }
  if (query.statut) where.push(`o.statut = ${push(query.statut)}::of_status`);
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const count = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM public.ordres_fabrication o JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
      LEFT JOIN public.clients c ON c.client_id=o.client_id ${whereSql}`, values,
  );
  const limit = push(query.pageSize);
  const offset = push((query.page - 1) * query.pageSize);
  const result = await pool.query<Parameters<typeof mapList>[0]>(
    `SELECT o.id::text AS id,o.numero,o.affaire_id::bigint::int AS affaire_id,o.commande_id::bigint::int AS commande_id,o.parent_of_id::bigint::int AS parent_of_id,o.root_of_id::bigint::int AS root_of_id,o.generation_batch_id::text AS generation_batch_id,o.generation_level::int AS generation_level,o.source_bom_line_id::text AS source_bom_line_id,o.structure_path,o.quantity_per_parent::float8 AS quantity_per_parent,o.quantity_cumulative::float8 AS quantity_cumulative,o.client_id,c.company_name AS client_company_name,
      o.piece_technique_id::text AS piece_technique_id,pt.code_piece,pt.designation AS piece_designation,
      o.quantite_lancee::float8 AS quantite_lancee,o.quantite_bonne::float8 AS quantite_bonne,o.quantite_rebut::float8 AS quantite_rebut,
      o.statut::text AS statut,o.priority::text AS priority,o.date_lancement_prevue::text AS date_lancement_prevue,
      o.date_fin_prevue::text AS date_fin_prevue,o.updated_at::text AS updated_at,
      COALESCE(ops.total_ops,0)::int AS total_ops,COALESCE(ops.done_ops,0)::int AS done_ops,
      COALESCE(ops.planned_ops,0)::int AS planned_ops
      FROM public.ordres_fabrication o JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
      LEFT JOIN public.clients c ON c.client_id=o.client_id
      LEFT JOIN LATERAL (
        SELECT count(*) AS total_ops,count(*) FILTER (WHERE op.status='DONE') AS done_ops,
          count(*) FILTER (WHERE ${committedOperationSql("op", "o")}) AS planned_ops
        FROM public.of_operations op
        WHERE op.of_id=o.id AND op.status::text<>'CANCELLED'
          AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      ) ops ON true
      ${whereSql} ORDER BY o.date_fin_prevue ASC NULLS LAST,o.id DESC LIMIT ${limit} OFFSET ${offset}`,
    values,
  );
  return { items: result.rows.map(mapList), total: count.rows[0]?.total ?? 0 };
}

export async function repoGetPlanningReferenceOf(id: number): Promise<PlanningOfDetail | null> {
  const header = await pool.query<Omit<PlanningOfDetail, "operations" | "id" | "quantite_lancee" | "quantite_bonne" | "quantite_rebut" | "total_ops" | "done_ops"> & {
    id: string; affaire_id: number | null; commande_id: number | null; parent_of_id: number | null; root_of_id: number | null; generation_batch_id: string | null; generation_level: number; source_bom_line_id: string | null; structure_path: string | null; quantity_per_parent: number; quantity_cumulative: number; quantite_lancee: number; quantite_bonne: number; quantite_rebut: number; total_ops: number; done_ops: number;
  }>(
    `SELECT o.id::text AS id,o.numero,o.affaire_id::bigint::int AS affaire_id,o.commande_id::bigint::int AS commande_id,o.parent_of_id::bigint::int AS parent_of_id,o.root_of_id::bigint::int AS root_of_id,o.generation_batch_id::text AS generation_batch_id,o.generation_level::int AS generation_level,o.source_bom_line_id::text AS source_bom_line_id,o.structure_path,o.quantity_per_parent::float8 AS quantity_per_parent,o.quantity_cumulative::float8 AS quantity_cumulative,o.client_id,c.company_name AS client_company_name,
      o.piece_technique_id::text AS piece_technique_id,pt.code_piece,pt.designation AS piece_designation,
      o.quantite_lancee::float8 AS quantite_lancee,o.quantite_bonne::float8 AS quantite_bonne,o.quantite_rebut::float8 AS quantite_rebut,
      o.statut::text AS statut,o.priority::text AS priority,o.date_lancement_prevue::text AS date_lancement_prevue,o.date_fin_prevue::text AS date_fin_prevue,
      o.updated_at::text AS updated_at,COALESCE(ops.total_ops,0)::int AS total_ops,COALESCE(ops.done_ops,0)::int AS done_ops,
      o.piece_technique_version_id::text AS piece_technique_version_id,
      o.technical_readiness,o.date_lancement_reelle::text AS date_lancement_reelle,o.date_fin_reelle::text AS date_fin_reelle
      FROM public.ordres_fabrication o JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
      LEFT JOIN public.clients c ON c.client_id=o.client_id
      LEFT JOIN LATERAL (SELECT count(*) AS total_ops,count(*) FILTER (WHERE status='DONE') AS done_ops FROM public.of_operations op WHERE op.of_id=o.id) ops ON true
      WHERE o.id=$1::bigint AND ${INDEPENDENT_OF_SQL} LIMIT 1`, [id],
  );
  const base = header.rows[0];
  if (!base) return null;
  const operations = await pool.query<Omit<PlanningOfOperation, "committed"> & {
    committed_start: Date | null; committed_end: Date | null;
  }>(
    `SELECT op.id::text AS id,op.phase::int AS phase,op.designation,op.poste_id::text AS poste_id,p.code AS poste_code,p.label AS poste_label,
      op.machine_id::text AS machine_id,m.code AS machine_code,m.name AS machine_name,
      ${PLANNED_OPERATION_DURATION_MINUTES_SQL} AS planned_duration_minutes,
      op.status::text AS status,op.started_at::text AS started_at,op.ended_at::text AS ended_at,op.updated_at::text AS updated_at,
      current_op.is_current,
      COALESCE(e.start_ts,t.committed_start) AS committed_start,
      COALESCE(e.end_ts,t.committed_end) AS committed_end
      FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
      LEFT JOIN public.postes p ON p.id=op.poste_id LEFT JOIN public.machines m ON m.id=op.machine_id
      CROSS JOIN LATERAL (
        SELECT op.status::text<>'CANCELLED' AND (op.revision_id IS NULL OR EXISTS (
          SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'
        )) AS is_current
      ) current_op
      LEFT JOIN LATERAL (
        SELECT e.start_ts,e.end_ts FROM public.planning_events e
        WHERE current_op.is_current AND e.of_operation_id=op.id AND e.archived_at IS NULL
          AND e.status<>'CANCELLED' AND e.end_ts>e.start_ts AND isfinite(e.start_ts) AND isfinite(e.end_ts)
        ORDER BY e.start_ts,e.id LIMIT 1
      ) e ON true
      LEFT JOIN public.planning_tasks t ON current_op.is_current AND e.start_ts IS NULL
        AND t.operation_id=op.id AND t.committed_end>t.committed_start
        AND isfinite(t.committed_start) AND isfinite(t.committed_end)
        AND ${subcontractOperationSql("op", "o")}
      WHERE o.id=$1::bigint ORDER BY op.phase ASC,op.id ASC`, [id],
  );
  return { ...mapList(base), piece_technique_version_id: base.piece_technique_version_id, technical_readiness: base.technical_readiness,
    date_lancement_reelle: base.date_lancement_reelle, date_fin_reelle: base.date_fin_reelle,
    operations: operations.rows.map(({ committed_start, committed_end, ...operation }) => ({
      ...operation,
      committed: committed_start && committed_end ? { start: committed_start.toISOString(), end: committed_end.toISOString() } : null,
    })) };
}
