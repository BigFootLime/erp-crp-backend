import { assertSeriesEditable, linkSeriesOperations } from "./machining-series.repository";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { WORKSHOP_INSTRUCTION_VALUES } from "./workshop-instructions.sql";
import { evaluateMachiningGrouping, machiningSignature, type CommonMachiningOperation, type MachiningGroupOperation } from "../domain/machining-group";
import { dossierSourceHash } from "../domain/of-dossier";
import type { CreateMachiningGroup, MachiningGroupPair } from "../validators/machining-group.validators";
import { insertAuditLog, type AuditContext } from "./production.repository";
import { assertNoActiveMachiningGroups, machiningGroupingInstalled } from "./machining-group-guards.repository";
import { commonCycleTarget, sharedBlankYield, type BlankRun, type SharedBlank } from "../domain/shared-blank";
import { readSharedLink, readSharedFeed, sharedMode, sharedOperation } from "./shared-blank.repository";
import { readPhysicalPhaseQuantities } from "./physical-route.repository";

type Db = Pick<PoolClient, "query">;

// A previously recorded link keeps its original execution mode when reopened.
type GroupEvidence = Omit<MachiningGroupPair, "mode"> & {
  mode?: MachiningGroupPair["mode"] | BlankRun;
  shared_blank?: SharedBlank;
  cycle_target?: number;
  base_number: string;
  base_quantity?: number;
  additional_number: string;
  additional_quantity: number;
  base_machining_started: boolean;
  base_subcontract_dispatched: boolean;
  base_dispatch_uncertain: boolean;
  base_machining_uncertain: boolean;
  operations: CommonMachiningOperation[];
};

type GroupRow = {
  id: string;
  evidence: GroupEvidence;
  expected_version: string;
  created_at: string;
  unlinked_at: string | null;
};

type Order = {
  id: number;
  numero: string;
  status: string;
  piece: string | null;
  article: string | null;
  client: string | null;
  indice: string | null;
  plan_reference: string | null;
  snapshot_hash: string | null;
  technical_readiness: string;
  rules_version: number;
  piece_version_id: string | null;
  source_hash: string | null;
  invalidated_at: string | null;
  quantity: number;
  updated_at: string;
  consolidated: boolean;
  dispatched: boolean;
  execution: boolean;
};

const groupColumns = "g.id::text,g.evidence,g.expected_version,g.created_at::text,g.unlinked_at::text";

async function assertInstalled(tx: Db) {
  if (!await machiningGroupingInstalled(tx)) {
    throw new HttpError(409, "MACHINING_GROUP_NOT_INSTALLED", "Le regroupement d’usinage doit être installé pour cette base.");
  }
}

async function lockPlanning(tx: Db) {
  if (!(await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE")).rowCount)
    throw new HttpError(409, "MACHINING_GROUP_PLANNING_NOT_READY", "La révision du planning est indisponible.");
}

async function lockOrders(tx: Db, ids: number[]) {
  const result = await tx.query("SELECT id FROM public.ordres_fabrication WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
  if (result.rowCount !== ids.length)
    throw new HttpError(404, "OF_NOT_FOUND", "Un OF sélectionné est introuvable.");
}

function present(row: GroupRow) {
  return {
    ...row.evidence, id: row.id, status: row.unlinked_at ? "UNLINKED" as const : "ACTIVE" as const,
    created_at: row.created_at, unlinked_at: row.unlinked_at,
  };
}

async function readPair(tx: Db, pair: Pick<MachiningGroupPair, 'base_of_id' | 'additional_of_id'>) {
  if (pair.base_of_id === pair.additional_of_id)
    throw new HttpError(422, "MACHINING_GROUP_SAME_OF", "Choisissez deux OF distincts.");

  const ids = [pair.base_of_id, pair.additional_of_id];
  const { rows } = await tx.query<Order>(
    `SELECT o.id::int, o.numero, o.statut::text AS status, o.piece_technique_id::text AS piece,
      o.article_id::text AS article, o.client_id::text AS client,
      COALESCE(NULLIF(btrim(v.indice_externe_original), ''),
        NULLIF(btrim(o.technical_snapshot #>> '{version,indice_externe}'), ''), NULLIF(btrim(v.indice), '')) AS indice,
      COALESCE(NULLIF(btrim(o.technical_snapshot #>> '{version,plan_reference}'), ''), NULLIF(btrim(v.plan_reference), '')) AS plan_reference,
      o.technical_snapshot_sha256 AS snapshot_hash, o.updated_at::text, o.quantite_lancee::float8 AS quantity,
      o.technical_readiness, COALESCE(o.preparation_rules_version, 0) AS rules_version,
      o.piece_technique_version_id::text AS piece_version_id, validation.source_hash, validation.invalidated_at::text,
      (EXISTS(SELECT 1 FROM public.production_consolidations g WHERE g.producer_of_id = o.id AND g.state = 'ACTIVE')
        OR EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id = o.id AND a.state = 'ACTIVE')) AS consolidated,
      (EXISTS(SELECT 1 FROM public.subcontract_work_package_ledger event
        JOIN public.subcontract_work_packages p ON p.id = event.package_id
        JOIN public.of_operations op ON op.id = p.of_operation_id
        WHERE op.of_id = o.id AND event.event_type IN ('ISSUE','RETURN'))
        OR EXISTS(SELECT 1 FROM public.subcontract_operation_completions completion
          JOIN public.of_operations op ON op.id = completion.operation_id WHERE op.of_id = o.id)
        OR EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes receipt
          JOIN public.commande_fournisseur_ligne line ON line.id = receipt.commande_fournisseur_ligne_id
          WHERE line.of_id = o.id AND line.type::text = 'SOUS_TRAITANCE' AND receipt.qty_received > 0)) AS dispatched,
      (o.date_lancement_reelle IS NOT NULL OR o.statut::text IN ('EN_COURS','EN_PAUSE','TERMINE','CLOTURE')
        OR o.quantite_bonne > 0 OR o.quantite_rebut > 0
        OR EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.of_id = o.id)
        OR EXISTS(SELECT 1 FROM public.of_time_logs t JOIN public.of_operations op ON op.id = t.of_operation_id WHERE op.of_id = o.id)
        OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.of_id = o.id)
        OR EXISTS(SELECT 1 FROM public.production_material_debits d WHERE d.of_id = o.id)) AS execution
    FROM public.ordres_fabrication o
    LEFT JOIN public.piece_technique_versions v ON v.id = o.piece_technique_version_id
    LEFT JOIN LATERAL (
      SELECT source_hash, invalidated_at FROM public.of_dossier_validations d
      WHERE d.of_id = o.id ORDER BY d.decided_at DESC, d.id DESC LIMIT 1
    ) validation ON true
    WHERE o.id = ANY($1::bigint[]) ORDER BY o.id`,
    [ids],
  );
  const base = rows.find(order => order.id === pair.base_of_id);
  const additional = rows.find(order => order.id === pair.additional_of_id);
  if (!base || !additional) throw new HttpError(404, "OF_NOT_FOUND", "Un OF sélectionné est introuvable.");
  return { base, additional };
}

async function readOperations(tx: Db, ids: number[]) {
  return (await tx.query<MachiningGroupOperation>(
    `SELECT op.id::text, op.of_id::int, op.phase, op.designation AS label,
      op.tp::float8 AS setup, op.tf_unit::float8 AS unit, op.qte::float8 AS base, op.coef::float8 AS coefficient,
      (op.revision_id IS NULL OR rev.statut = 'ACTIVE') AS active,
      op.status::text <> 'CANCELLED' AS available,
      (op.ended_at IS NOT NULL OR op.status::text = 'DONE') AS finished,
      (op.started_at IS NOT NULL OR op.ended_at IS NOT NULL OR op.status::text IN ('RUNNING','DONE','PAUSED')
        OR EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.operation_id = op.id)
        OR EXISTS(SELECT 1 FROM public.of_time_logs t WHERE t.of_operation_id = op.id)
        OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id = op.id)) AS started,
      CASE WHEN op.revision_id IS NULL OR rev.statut = 'ACTIVE' THEN
        COALESCE(frozen.definition->>'type_operation', source.type_operation::text)
      ELSE COALESCE(frozen.definition->>'type_operation', CASE
        WHEN frozen.definition->>'family' IN ('F','FTRAD') THEN 'FRAISAGE'
        WHEN frozen.definition->>'family' IN ('T','TTRAD') THEN 'TOURNAGE' END)
      END AS type,
      CASE WHEN (op.revision_id IS NULL OR rev.statut = 'ACTIVE') AND frozen.definition IS NOT NULL
        THEN frozen.definition || jsonb_build_object(
          'numero_programme', workshop.program, 'programme_ponctuel', workshop.ponctuel,
          'programmes_complementaires', workshop.extra_programs, 'consignes', workshop.instruction
        ) END AS definition
      FROM public.of_operations op
      JOIN public.ordres_fabrication owner ON owner.id = op.of_id
      LEFT JOIN public.of_revisions rev ON rev.id = op.revision_id
      LEFT JOIN public.pieces_techniques_operations source ON source.id = op.source_piece_operation_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN op.revision_id IS NULL OR rev.statut = 'ACTIVE'
          THEN owner.technical_snapshot->'operations' ELSE rev.snapshot->'operations' END AS operations
      ) scope
      LEFT JOIN LATERAL (
        SELECT definition
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(scope.operations)='array'
          THEN scope.operations ELSE '[]'::jsonb END) frozen(definition)
        WHERE frozen.definition->>'phase' = op.phase::text
        ORDER BY (frozen.definition->>'id' IS NOT DISTINCT FROM op.source_piece_operation_id::text) DESC
        LIMIT 1
      ) frozen ON true
      LEFT JOIN public.workshop_operation_settings ow ON ow.of_operation_id = op.id
      CROSS JOIN LATERAL (SELECT frozen.definition AS s) instruction
      ${WORKSHOP_INSTRUCTION_VALUES}
      WHERE op.of_id = ANY($1::bigint[]) ORDER BY op.of_id,op.phase,op.id`,
    [ids],
  )).rows;
}

function isDossierValidated(order: Order, operations: MachiningGroupOperation[]) {
  if (order.technical_readiness !== "VALIDATED" || !order.snapshot_hash || !order.piece_version_id) return false;
  if (order.rules_version < 2) return true;
  return order.invalidated_at === null && order.source_hash === dossierSourceHash({
    technicalHash: order.snapshot_hash, revision: order.piece_version_id, quantity: order.quantity,
    operations: operations.filter(operation => operation.active),
  });
}

async function previewSharedBlank(tx: Db, base: Order, additional: Order) {
  if (!base.article || !additional.article || !base.client || base.client !== additional.client ||
    !base.piece || !additional.piece || base.piece === additional.piece || base.article === additional.article)
    throw new HttpError(422, "SHARED_BLANK_REFERENCES", "Choisissez deux références distinctes du même client.");
  if (base.status !== "BROUILLON" || additional.status !== "BROUILLON" || additional.snapshot_hash ||
    base.execution || additional.execution || base.dispatched || additional.dispatched || additional.rules_version < 2)
    throw new HttpError(409,"SHARED_BLANK_STARTED","Sélectionnez le dossier de découpe validé puis le second OF en préparation, avant planification et pointage.");
  const ids = [base.id, additional.id];
  await assertNoActiveMachiningGroups(tx, ids);
  const operations = await readOperations(tx, [base.id]);
  if (!isDossierValidated(base, operations))
    throw new HttpError(409,"SHARED_BLANK_BASE_INCOMPLETE","Validez le dossier du premier OF et confirmez sa matière avant de lier le second.");
  const [cut, lead] = operations.filter(op => op.active && op.available);
  if (cut?.type !== "DECOUPE" || !["FRAISAGE","TOURNAGE","REPRISE"].includes(lead?.type ?? ""))
    throw new HttpError(422,"SHARED_BLANK_ROUTE","Commencez le premier OF par la découpe puis une phase d’usinage.");
  const source = (await tx.query<{ rule: Record<string, unknown>; base_ref:string; additional_ref:string }>(`
    SELECT n.debit_rule AS rule,art.code AS base_ref,second.code AS additional_ref
    FROM public.ordres_fabrication a JOIN public.ordres_fabrication b ON b.id=$2
    JOIN public.articles art ON art.id=a.article_id JOIN public.articles second ON second.id=b.article_id
    JOIN public.of_material_needs n ON n.of_id=a.id AND n.operation_id=$3 AND n.superseded_at IS NULL
      AND n.need_kind='MATIERE' AND n.debit_rule->>'form'='BAR'
    WHERE a.id=$1 AND a.parent_of_id IS NULL AND b.parent_of_id IS NULL
      AND b.technical_preparation->'index_rework' IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.of_material_needs other WHERE other.of_id=ANY($4::bigint[])
        AND other.need_kind='MATIERE' AND other.superseded_at IS NULL AND other.id<>n.id)
      AND NOT EXISTS(SELECT 1 FROM public.of_symmetric_split_members s WHERE s.of_id=ANY($4::bigint[]))
      AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=a.id AND op.conversion_input_qty IS NOT NULL
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')))
      AND NOT EXISTS(SELECT 1 FROM public.planning_events e JOIN public.of_operations op ON op.id=e.of_operation_id
        WHERE op.of_id=ANY($4::bigint[]) AND e.archived_at IS NULL AND e.status<>'CANCELLED')
  `, [base.id, additional.id, cut.id, ids])).rows[0];
  if (!source) throw new HttpError(409,"SHARED_BLANK_SOURCE","Confirmez une seule matière en barre sur le premier OF. Retirez tout autre débit, conversion, paire ou créneau.");
  const counts = sharedBlankYield(base.quantity, additional.quantity, Number(source.rule.piecesPerBlank));
  const targets = await readPhysicalPhaseQuantities(tx, [base.id]);
  if (targets.get(cut.id)?.target !== counts.blanks)
    throw new HttpError(409,"SHARED_BLANK_YIELD","Vérifiez le rendement par brut et la liaison entre découpe et usinage.");
  const program = String(lead.definition?.numero_programme ?? "").trim() || null;
  if (!program)
    throw new HttpError(409,"SHARED_BLANK_PROGRAM","Renseignez le programme du premier OF pour partager son cycle.");
  const shared_blank: SharedBlank = {
    ...counts, source_cut: cut.id, source_operation: lead.id, source_type: lead.type!, source_program: program,
    source_phase: lead.phase, source_rule: source.rule, base_reference: source.base_ref, additional_reference: source.additional_ref,
  };
  const evidence: GroupEvidence = {
    mode: 'SHARED_CYCLE', shared_blank, base_of_id:base.id, additional_of_id:additional.id, base_number:base.numero,
    additional_number:additional.numero, base_quantity:base.quantity, additional_quantity:additional.quantity,
    base_machining_started:false, base_subcontract_dispatched:false, base_dispatch_uncertain:false,
    base_machining_uncertain:false, operations:[],
  };
  return { ...evidence, expected_version: createHash("sha256").update(JSON.stringify([base,additional,evidence])).digest("hex") };
}

async function previewTx(tx: Db, pair: MachiningGroupPair) {
  const { base, additional } = await readPair(tx, pair);
  if ([base, additional].some(order => ["ANNULE", "TERMINE", "CLOTURE"].includes(order.status)))
    throw new HttpError(409, "MACHINING_GROUP_OF_CLOSED", "Un OF annulé, terminé ou clôturé ne peut pas être regroupé.");
  if (base.consolidated || additional.consolidated)
    throw new HttpError(409, "MACHINING_GROUP_CONSOLIDATION_CONFLICT", "Un OF appartient à une consolidation de production active.");
  if (pair.mode === "SHARED_CYCLE") return previewSharedBlank(tx, base, additional);
  if (!base.piece || !base.article || !base.indice || base.piece !== additional.piece || base.article !== additional.article ||
    base.client !== additional.client || base.indice !== additional.indice || base.plan_reference !== additional.plan_reference)
    throw new HttpError(409, "MACHINING_GROUP_PIECE_MISMATCH", "Les deux OF doivent concerner le même article, client, plan et indice client.");
  if (!Number.isFinite(additional.quantity) || additional.quantity <= 0)
    throw new HttpError(409, "MACHINING_GROUP_INVALID_QUANTITY", "La quantité à fabriquer de l’OF à rattacher doit être positive.");

  const ids = [base.id, additional.id];
  await assertNoActiveMachiningGroups(tx, ids);
  const operations = await readOperations(tx, ids);
  const baseOperations = operations.filter(operation => operation.of_id === base.id);
  const additionalOperations = operations.filter(operation => operation.of_id === additional.id);
  if (!isDossierValidated(base, baseOperations) || !isDossierValidated(additional, additionalOperations))
    throw new HttpError(409, "MACHINING_GROUP_DOSSIER_NOT_VALIDATED", "Validez les dossiers des deux OF avant de regrouper leur usinage.");
  const result = evaluateMachiningGrouping(baseOperations, additionalOperations, base.dispatched, additional.dispatched, additional.execution);
  if (pair.mode === "SERIES") {
    if (!base.piece_version_id || base.piece_version_id !== additional.piece_version_id || base.dispatched || additional.dispatched || base.quantity <= 0)
      throw new HttpError(409, "MACHINING_SERIES_INCOMPATIBLE", "Choisissez deux OF actifs de la même version technique avant tout départ en sous-traitance.");
    await assertSeriesEditable(tx, result.operations);
  }
  const evidence: GroupEvidence = {
    ...(pair.mode === "SERIES" ? {mode: "SERIES" as const, base_quantity:base.quantity} : {}),
    base_of_id: base.id,
    additional_of_id: additional.id,
    base_number: base.numero,
    additional_number: additional.numero,
    additional_quantity: additional.quantity,
    base_machining_started: result.baseMachiningStarted,
    base_subcontract_dispatched: base.dispatched,
    base_dispatch_uncertain: result.baseDispatchUncertain,
    base_machining_uncertain: result.baseMachiningUncertain,
    operations: result.operations,
  };
  // Corrections on the OF keep its original technical snapshot. Even when
  // both dossiers were corrected identically, require a fresh preview.
  const programs = operations.filter(op => op.active && op.available).map(machiningSignature);
  const expected_version = createHash("sha256").update(JSON.stringify([evidence, base, additional, programs])).digest("hex");
  return { ...evidence, expected_version };
}

export async function repoPreviewMachiningGroup(pair: MachiningGroupPair) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await assertInstalled(tx);
    const preview = await previewTx(tx, pair);
    await tx.query("COMMIT");
    return preview;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

export async function repoGetMachiningGroup(ofId: number) {
  await assertInstalled(pool);
  const { rows } = await pool.query<GroupRow>(
    `SELECT ${groupColumns}
      FROM public.production_machining_group_members m
      JOIN public.production_machining_groups g ON g.id = m.group_id
      WHERE m.of_id = $1 AND m.active AND g.unlinked_at IS NULL`,
    [ofId],
  );
  const record = rows[0];
  if (record && sharedMode(record.evidence.mode)) {
    const link = await readSharedLink(pool, ofId);
    if (!link || link.group_id !== record.id) return { group:null };
    const feed = await readSharedFeed(pool, link);
    if (link.mode === "SHARED_CYCLE" && feed?.source_current && feed.follower_current && feed.joint)
      record.evidence.cycle_target = commonCycleTarget(link.shared_blank.blanks, feed);
    if (feed?.follower_current && feed.follower)
      record.evidence.operations = [sharedOperation(link.shared_blank,feed)];
  }
  return { group: rows[0] ? present(rows[0]) : null };
}

async function command<T>(write: (tx: PoolClient) => Promise<T>) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await assertInstalled(tx);
    await lockPlanning(tx);
    return write(tx);
  });
}

export async function repoCreateMachiningGroup(input: CreateMachiningGroup, audit: AuditContext) {
  return command(async tx => {
    const prior = (await tx.query<GroupRow>(
      `SELECT ${groupColumns} FROM public.production_machining_groups g WHERE g.idempotency_key = $1::uuid`,
      [input.idempotency_key],
    )).rows[0];
    if (prior) {
      if (prior.evidence.base_of_id !== input.base_of_id || prior.evidence.additional_of_id !== input.additional_of_id ||
        (prior.evidence.mode ?? "SIMPLE") !== (input.mode ?? "SIMPLE") || prior.expected_version !== input.expected_version)
        throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Cette clé correspond à un autre regroupement d’usinage.");
      return { group: present(prior) };
    }

    if (input.base_of_id === input.additional_of_id)
      throw new HttpError(422, "MACHINING_GROUP_SAME_OF", "Choisissez deux OF distincts.");
    const ids = [input.base_of_id, input.additional_of_id].sort((a,b) => a - b);
    await lockOrders(tx, ids);
    const { expected_version, ...evidence } = await previewTx(tx, input);
    if (expected_version !== input.expected_version)
      throw new HttpError(409, "MACHINING_GROUP_PREVIEW_CHANGED", "Les OF ou leurs phases ont changé. Recalculez le regroupement.");

    const { rows } = await tx.query<GroupRow>(
      `INSERT INTO public.production_machining_groups AS g
        (base_of_id,additional_of_id,expected_version,idempotency_key,evidence,created_by)
        VALUES ($1,$2,$3,$4::uuid,$5::jsonb,$6) RETURNING ${groupColumns}`,
      [input.base_of_id, input.additional_of_id, expected_version, input.idempotency_key, JSON.stringify(evidence), audit.user_id],
    );
    const group = rows[0];
    await tx.query(
      `INSERT INTO public.production_machining_group_members(group_id,of_id)
        SELECT $1::uuid, of_id FROM unnest($2::bigint[]) AS members(of_id)`,
      [group.id, ids],
    );
    if (evidence.mode === "SERIES") await linkSeriesOperations(tx, evidence.operations, true);
    await insertAuditLog(tx, audit, {
      action: "production.machining-group.link", entity_type: "production_machining_groups", entity_id: group.id, details: evidence,
    });
    return { group: present(group) };
  });
}

export async function repoUnlinkMachiningGroup(groupId: string, audit: AuditContext) {
  return command(async tx => {
    const previous = (await tx.query<GroupRow>(
      `SELECT ${groupColumns} FROM public.production_machining_groups g WHERE g.id = $1::uuid FOR UPDATE`,
      [groupId],
    )).rows[0];
    if (!previous) throw new HttpError(404, "MACHINING_GROUP_NOT_FOUND", "Regroupement d’usinage introuvable.");
    if (previous.unlinked_at) return { group: present(previous) };
    if (sharedMode(previous.evidence.mode)) {
      const pair = previous.evidence;
      await lockOrders(tx,[pair.base_of_id,pair.additional_of_id]);
      const {base,additional}=await readPair(tx,pair);
      if (base.execution || additional.execution || base.status !== "BROUILLON" || additional.status !== "BROUILLON")
        throw new HttpError(409,"SHARED_BLANK_USED","Les OF sont planifiés ou démarrés. Conservez le lien pour la traçabilité du brut.");
      const link = await readSharedLink(tx, pair.additional_of_id);
      if (!link || link.group_id !== groupId) throw new HttpError(409,"SHARED_BLANK_CHANGED","Actualisez le lien matière.");
      const feed = await readSharedFeed(tx, link);
      if (feed?.joint) {
        const operations=[sharedOperation(link.shared_blank,feed)];
        await assertSeriesEditable(tx,operations);
        await linkSeriesOperations(tx,operations,false);
      }
      if (additional.snapshot_hash)
        throw new HttpError(409,"SHARED_BLANK_VALIDATED","Reprenez la préparation du second OF avant de délier ses bruts.");
    }
    if (previous.evidence.mode === "SERIES") {
      await lockOrders(tx, [previous.evidence.base_of_id,previous.evidence.additional_of_id]);
      await assertSeriesEditable(tx, previous.evidence.operations);
      await linkSeriesOperations(tx, previous.evidence.operations, false);
    }

    const updated = (await tx.query<GroupRow>(
      `UPDATE public.production_machining_groups AS g SET unlinked_at = now(), unlinked_by = $2
        WHERE g.id = $1::uuid RETURNING ${groupColumns}`,
      [groupId, audit.user_id],
    )).rows[0];
    await tx.query("UPDATE public.production_machining_group_members SET active = false WHERE group_id = $1::uuid", [groupId]);
    await insertAuditLog(tx, audit, {
      action: "production.machining-group.unlink", entity_type: "production_machining_groups", entity_id: groupId,
      details: { base_of_id: previous.evidence.base_of_id, additional_of_id: previous.evidence.additional_of_id },
    });
    return { group: present(updated) };
  });
}
