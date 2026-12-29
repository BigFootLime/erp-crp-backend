import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { assertWorkshopPaperScan, listWorkshopPaperScans } from "../../subcontract/subcontract-paper-proof.repository";
import { assertNoActiveMachiningGroups } from "./machining-group-guards.repository";
import { insertAuditLog, type AuditContext } from "./production.repository";
import { evaluateOfPreparation } from "./production-preparation.repository";
import { suitableSymmetricFinishingRoute } from "../domain/preparation-rules";

type Db = Pick<PoolClient, "query">;
type MemberRole = "COMMON" | "LEFT" | "RIGHT";
type Candidate = {
  id: number;
  article_id: string | null;
  client_id: string | null;
  commande_id: string | null;
  commande_ligne_id: string | null;
  parent_of_id: string | null;
  quantity: number;
  status: string;
  first_operation: string | null;
  last_operation: string | null;
  started: boolean;
  finished: boolean;
  has_material: boolean;
  order_matches_reference: boolean;
  preparation_mutable: boolean;
};

type SplitMember = {
  of_id: number;
  number: string;
  operation_id: string | null;
  member_role: MemberRole;
};

export async function symmetricSplitInstalled(db: Db) {
  return (await db.query("SELECT to_regclass('public.of_symmetric_split_members') IS NOT NULL AS installed"))
    .rows[0]?.installed === true;
}

async function assertInstalled(db: Db) {
  if (!await symmetricSplitInstalled(db))
    throw new HttpError(409, "SYMMETRIC_SPLIT_NOT_INSTALLED", "La séparation de références doit être installée sur cette base.");
}

async function readSplit(db: Db, ofId: number) {
  const { rows } = await db.query<{
    id: string;
    members: SplitMember[];
    released_quantity: number | null;
    inspection_version_id: string | null;
    released_at: string | null;
  }>(`
    SELECT split.id, release.quantity AS released_quantity, release.inspection_version_id,
      release.created_at::text AS released_at,
      jsonb_agg(jsonb_build_object('of_id', member.of_id, 'number', owner.numero,
        'operation_id', member.operation_id, 'member_role', member.member_role) ORDER BY member.member_role) AS members
    FROM public.of_symmetric_split_members selected
    JOIN public.of_symmetric_splits split ON split.id=selected.split_id
    JOIN public.of_symmetric_split_members member ON member.split_id=split.id
    JOIN public.ordres_fabrication owner ON owner.id=member.of_id
    LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=split.id
    WHERE selected.of_id=$1
    GROUP BY split.id, release.split_id`, [ofId]);
  return rows[0] ?? null;
}

export async function repoGetSymmetricOfSplit(ofId: number) {
  if (!await symmetricSplitInstalled(pool)) return { enabled: false, split: null, inspection_options: [] };
  const split = await readSplit(pool, ofId);
  const needsInspection = split?.released_at === null
    && split.members.some(m => m.member_role === "COMMON" && m.of_id === ofId);
  return { enabled: true, split, inspection_options: needsInspection ? await listWorkshopPaperScans(pool, ofId, true) : [] };
}

export async function readSymmetricOfMemberTx(db: Db, ofId: number) {
  if (!await symmetricSplitInstalled(db)) return null;
  const { rows } = await db.query<{
    member_role: MemberRole; operation_id: string | null; released_quantity: number | null;
    common_of_id: number; common_number: string; common_route_current: boolean;
  }>(`
    SELECT member.member_role, member.operation_id, release.quantity AS released_quantity,
      source.of_id::int AS common_of_id, base.numero AS common_number,
      COALESCE(base.statut::text NOT IN ('ANNULE') AND source.operation_id = (
        SELECT op.id FROM public.of_operations op
        LEFT JOIN public.of_revisions revision ON revision.id=op.revision_id
        WHERE op.of_id=base.id AND op.status::text<>'CANCELLED'
          AND (op.revision_id IS NULL OR revision.statut='ACTIVE')
        ORDER BY op.phase DESC,op.id DESC LIMIT 1
      ),false) AS common_route_current
    FROM public.of_symmetric_split_members member
    JOIN public.of_symmetric_split_members source ON source.split_id=member.split_id AND source.member_role='COMMON'
    JOIN public.ordres_fabrication base ON base.id=source.of_id
    LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=member.split_id
    WHERE member.of_id=$1`, [ofId]);
  return rows[0] ?? null;
}

async function lockPlanning(db: Db) {
  await db.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
}

async function invalidateSplitPlanning(db: Db, operationIds: string[]) {
  await db.query(`WITH settings AS (
    UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp()
    WHERE singleton RETURNING revision
  ) INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision)
    SELECT 'planning_tasks','op:'||unnest($1::text[]),revision FROM settings`, [operationIds]);
}

async function lockCandidates(db: Db, ids: number[]) {
  await db.query("SELECT id FROM public.ordres_fabrication WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
  return (await db.query<Candidate>(`
    SELECT owner.id::int, owner.article_id::text, owner.client_id::text,
      owner.commande_id::text, owner.commande_ligne_id::text, owner.parent_of_id::text,
      owner.quantite_lancee::float8 AS quantity, owner.statut::text AS status,
      route.first_operation, route.last_operation, COALESCE(route.started,false) AS started,
      COALESCE(route.finished,false) AS finished,
      (owner.statut::text='BROUILLON' AND owner.technical_snapshot_sha256 IS NULL
        AND owner.technical_readiness IS DISTINCT FROM 'VALIDATED') AS preparation_mutable,
      COALESCE(CASE
        WHEN owner.commande_id IS NULL THEN owner.commande_ligne_id IS NULL
        WHEN customer_order.order_type='INTERNE' THEN owner.commande_ligne_id IS NULL
          OR customer_line.commande_id=owner.commande_id
        ELSE customer_line.commande_id=owner.commande_id AND customer_order.client_id=owner.client_id
          AND (customer_line.article_id=owner.article_id OR (customer_line.article_id IS NULL
            AND customer_line.piece_technique_id=owner.piece_technique_id
            AND customer_line.piece_technique_version_id=owner.piece_technique_version_id))
      END,false) AS order_matches_reference,
      (EXISTS (SELECT 1 FROM public.of_material_needs n
          WHERE n.of_id=owner.id AND n.need_kind='MATIERE' AND n.superseded_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(owner.technical_snapshot #> '{preparation_evidence,purchases}','[]')) p
          WHERE p->>'type_achat'='MATIERE'
        ) OR EXISTS (
          SELECT 1 FROM public.stock_reservations res
          JOIN public.articles_matiere mp ON mp.article_id=res.article_id
          WHERE res.of_id=owner.id AND res.status='ACTIVE'
        )) AS has_material
    FROM public.ordres_fabrication owner
    LEFT JOIN public.commande_client customer_order ON customer_order.id=owner.commande_id
    LEFT JOIN public.commande_ligne customer_line ON customer_line.id=owner.commande_ligne_id
    LEFT JOIN LATERAL (
      SELECT (array_agg(op.id::text ORDER BY op.phase, op.id))[1] AS first_operation,
        (array_agg(op.id::text ORDER BY op.phase DESC, op.id DESC))[1] AS last_operation,
        bool_or(op.status::text NOT IN ('TODO','READY') OR op.started_at IS NOT NULL) AS started,
        bool_and(op.status::text='DONE') AS finished
      FROM public.of_operations op
      LEFT JOIN public.of_revisions rev ON rev.id=op.revision_id
      WHERE op.of_id=owner.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR rev.statut='ACTIVE')
    ) route ON true
    WHERE owner.id=ANY($1::bigint[])`, [ids])).rows;
}

export async function registerSymmetricFinishingOperationTx(db: Db, ofId: number) {
  const member = await readSymmetricOfMemberTx(db, ofId);
  if (!member || member.member_role === "COMMON" || member.operation_id) return;
  const first = (await db.query<{ id: string }>(`
    SELECT op.id::text FROM public.of_operations op
    LEFT JOIN public.of_revisions revision ON revision.id=op.revision_id
    WHERE op.of_id=$1 AND op.status::text<>'CANCELLED'
      AND (op.revision_id IS NULL OR revision.statut='ACTIVE')
    ORDER BY op.phase,op.id LIMIT 1`, [ofId])).rows[0];
  if (!first || !member.common_route_current)
    throw new HttpError(409, "SYMMETRIC_SPLIT_ROUTE_CHANGED", "Vérifiez la gamme commune et les phases de finition.");
  await db.query(`UPDATE public.of_symmetric_split_members
    SET operation_id=$2::uuid WHERE of_id=$1 AND operation_id IS NULL`, [ofId, first.id]);
  await invalidateSplitPlanning(db, [first.id]);
}

export async function readSymmetricPlanningLinksTx(db: Db) {
  if (!await symmetricSplitInstalled(db)) return [];
  return (await db.query<{predecessor:string; successor:string; quantity:number; released:number}>(`
    SELECT source.operation_id::text AS predecessor,finish.operation_id::text AS successor,
      target.quantite_lancee::float8 AS quantity,COALESCE(release.quantity,0)::float8 AS released
    FROM public.of_symmetric_split_members finish
    JOIN public.ordres_fabrication target ON target.id=finish.of_id AND target.statut::text<>'ANNULE'
    JOIN public.of_operations op ON op.id=finish.operation_id AND op.status::text<>'CANCELLED'
    LEFT JOIN public.of_revisions revision ON revision.id=op.revision_id
    JOIN public.of_symmetric_split_members source ON source.split_id=finish.split_id AND source.member_role='COMMON'
    LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=finish.split_id
    WHERE finish.member_role IN ('LEFT','RIGHT') AND (op.revision_id IS NULL OR revision.statut='ACTIVE')`)).rows;
}

export async function repoBindSymmetricOfSplit(
  commonId: number, input: { leftOfId: number; rightOfId: number; idempotencyKey: string }, audit: AuditContext
) {
  const ids = [commonId, input.leftOfId, input.rightOfId];
  if (new Set(ids).size !== 3)
    throw new HttpError(422, "SYMMETRIC_SPLIT_DUPLICATE_ORDER", "Choisissez trois OF distincts.");
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await assertInstalled(tx);
    await lockPlanning(tx);
    const existing = (await tx.query<{ id: string }>(
      "SELECT id FROM public.of_symmetric_splits WHERE idempotency_key=$1", [input.idempotencyKey]
    )).rows[0];
    if (existing) {
      const replay = await readSplit(tx, commonId);
      if (replay?.id === existing.id
        && replay.members.some(m => m.member_role === "COMMON" && m.of_id === commonId)
        && replay.members.some(m => m.member_role === "LEFT" && m.of_id === input.leftOfId)
        && replay.members.some(m => m.member_role === "RIGHT" && m.of_id === input.rightOfId))
        return { split: replay };
      throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Cette clé correspond à une autre paire.");
    }

    const candidates = await lockCandidates(tx, ids);
    const common = candidates.find(row => row.id === commonId);
    const left = candidates.find(row => row.id === input.leftOfId);
    const right = candidates.find(row => row.id === input.rightOfId);
    if (!common || !left || !right) throw new HttpError(404, "OF_NOT_FOUND", "Un des OF est introuvable.");
    if (candidates.some(row => !row.article_id || row.client_id !== common.client_id || row.parent_of_id)
      || new Set(candidates.map(row => row.article_id)).size !== 3)
      throw new HttpError(422, "SYMMETRIC_SPLIT_REFERENCES", "Choisissez trois références distinctes du même client, hors assemblage.");
    if (common.commande_id || common.commande_ligne_id)
      throw new HttpError(422, "SYMMETRIC_SPLIT_COMMON_ORDER", "Rattachez la commande à la référence gauche ou droite.");
    if (!left.order_matches_reference || !right.order_matches_reference)
      throw new HttpError(422, "SYMMETRIC_SPLIT_ORDER_REFERENCE",
        "Choisissez l’OF issu de la ligne commandée pour la référence à livrer.");
    if (!Number.isSafeInteger(common.quantity) || common.quantity <= 0
      || candidates.some(row => row.quantity !== common.quantity))
      throw new HttpError(422, "SYMMETRIC_SPLIT_QUANTITY", "Prévoyez la même quantité entière sur les trois OF.");
    if (candidates.some(row => row.started || !["BROUILLON", "PLANIFIE"].includes(row.status)) || !common.last_operation)
      throw new HttpError(409, "SYMMETRIC_SPLIT_ROUTE", "Validez la gamme de l’OF commun et liez la paire avant de démarrer la fabrication.");
    if (left.has_material || right.has_material)
      throw new HttpError(409, "SYMMETRIC_SPLIT_DUPLICATE_MATERIAL", "Rattachez la matière et la découpe à l’OF commun.");
    if ((await tx.query("SELECT 1 FROM public.of_symmetric_split_members WHERE of_id=ANY($1::bigint[])", [ids])).rowCount)
      throw new HttpError(409, "SYMMETRIC_SPLIT_ALREADY_LINKED", "Un de ces OF appartient déjà à une paire.");
    await assertNoActiveMachiningGroups(tx, ids);

    for (const finishing of [left, right]) {
      if (finishing.first_operation) continue;
      if (!finishing.preparation_mutable)
        throw new HttpError(409, "SYMMETRIC_SPLIT_ROUTE", "Choisissez un OF de finition en préparation ou avec une gamme déjà générée.");
      const { sources, decisions } = await evaluateOfPreparation(tx, finishing.id);
      if (!sources.version || !suitableSymmetricFinishingRoute({
        manufacturing_mode:sources.version.manufacturing_mode, component_count:sources.components.length,
        operations:sources.operations, purchases:sources.purchases, decisions,
      }))
        throw new HttpError(409, "SYMMETRIC_SPLIT_DUPLICATE_MATERIAL", "Choisissez une gamme de finition alimentée par l’OF commun, sans brut, débit ou assemblage.");
    }

    if ((!left.first_operation || !right.first_operation) && !(await tx.query<{ accepts_drafts:boolean }>(`
      SELECT NOT attnotnull AS accepts_drafts FROM pg_attribute
      WHERE attrelid='public.of_symmetric_split_members'::regclass AND attname='operation_id'`, [])).rows[0]?.accepts_drafts)
      throw new HttpError(409, "SYMMETRIC_SPLIT_PREPARATION_NOT_INSTALLED", "La préparation gauche/droite doit être mise à jour sur cette base.");

    const { rows: [split] } = await tx.query<{ id: string }>(`
      INSERT INTO public.of_symmetric_splits (idempotency_key, created_by)
      VALUES ($1, $2) RETURNING id`, [input.idempotencyKey, audit.user_id]);
    await tx.query(`
      INSERT INTO public.of_symmetric_split_members (split_id, member_role, of_id, operation_id)
      VALUES ($1,'COMMON',$2,$3), ($1,'LEFT',$4,$5), ($1,'RIGHT',$6,$7)`,
      [split.id, commonId, common.last_operation, left.id, left.first_operation, right.id, right.first_operation]);
    await invalidateSplitPlanning(tx, [common.last_operation, left.first_operation, right.first_operation]
      .filter((id): id is string => id !== null));
    await insertAuditLog(tx, audit, {
      action: "production.symmetric-split.link", entity_type: "of_symmetric_splits", entity_id: split.id,
      details: { commonId, leftOfId: left.id, rightOfId: right.id },
    });
    return { split: await readSplit(tx, commonId) };
  });
}

export async function repoReleaseSymmetricOfSplit(commonId: number, inspectionVersionId: string, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await assertInstalled(tx);
    await lockPlanning(tx);
    const split = await readSplit(tx, commonId);
    const source = split?.members.find(m => m.member_role === "COMMON" && m.of_id === commonId);
    if (!split || !source) throw new HttpError(404, "SYMMETRIC_SPLIT_NOT_FOUND", "L’OF commun est introuvable.");
    if (split.released_quantity !== null) {
      if (split.inspection_version_id === inspectionVersionId) return { split };
      throw new HttpError(409, "SYMMETRIC_SPLIT_ALREADY_RELEASED", "La séparation a déjà été enregistrée.");
    }

    const orders = await lockCandidates(tx, split.members.map(m => m.of_id));
    const common = orders.find(o => o.id === commonId);
    if (!common || !source.operation_id || common.last_operation !== source.operation_id
      || split.members.some(m => m.member_role !== "COMMON" && !orders.some(o =>
        o.id === m.of_id && m.operation_id !== null && o.first_operation === m.operation_id && !o.started
        && ["BROUILLON", "PLANIFIE"].includes(o.status) && o.quantity === common.quantity && !o.has_material && o.order_matches_reference)))
      throw new HttpError(409, "SYMMETRIC_SPLIT_ROUTE_CHANGED", "Vérifiez les phases et quantités des trois OF.");
    if (!common.finished || !["EN_COURS", "EN_PAUSE", "TERMINE"].includes(common.status))
      throw new HttpError(409, "SYMMETRIC_SPLIT_NO_CONFIRMED_PAIRS", "Terminez toutes les phases communes avant de séparer les références.");
    const { rows: [done] } = await tx.query<{ good: number; pending: number; rework: number }>(`
      SELECT q.good::float8, q.pending::float8, q.rework::float8
      FROM public.of_operations op
      JOIN public.production_operation_quantities q ON q.operation_id=op.id
      WHERE op.id=$1 AND op.status::text='DONE'`, [source.operation_id]);
    if (!done || !Number.isSafeInteger(done.good) || done.good <= 0 || done.pending > 0 || done.rework > 0)
      throw new HttpError(409, "SYMMETRIC_SPLIT_NO_CONFIRMED_PAIRS", "Terminez l’usinage commun et statuez sur ses quantités avant la séparation.");
    await assertWorkshopPaperScan(tx, commonId, inspectionVersionId);
    await tx.query(`
      INSERT INTO public.of_symmetric_split_releases (split_id, quantity, inspection_version_id, created_by)
      VALUES ($1, $2, $3, $4)`, [split.id, done.good, inspectionVersionId, audit.user_id]);
    await invalidateSplitPlanning(tx, split.members.flatMap(member => member.operation_id ? [member.operation_id] : []));
    await insertAuditLog(tx, audit, {
      action: "production.symmetric-split.release", entity_type: "of_symmetric_splits", entity_id: split.id,
      details: { quantity: done.good, inspectionVersionId, commonId, members: split.members },
    });
    return { split: await readSplit(tx, commonId) };
  });
}
