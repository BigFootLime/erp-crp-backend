import { sameOfVersion } from "../domain/of-version-token";
import { consolidationDueDate } from "./consolidation-date.sql";
import { shortfallSchemaAvailable } from "./production-shortfall.repository";
import { PLANNED_OPERATION_DURATION_MINUTES_SQL } from "../domain/planned-operation-duration";
import { committedOperationSql } from '../../planning/repository/committed-operation.sql';
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import {
  copyPieceOperationsToOf,
  loadApplicableTechnicalSnapshot,
} from "../domain/of-generation";
import {
  buildConsolidationPlan,
  sourceCommercialQuantity,
  type ConsolidationSource,
} from "../domain/consolidation-rules";
import { frozenYieldGoodOutputNumber } from '../domain/frozen-yield';
import { quantity } from '../domain/of-material';
import {
  PREPARATION_RULES_VERSION,
  sourceHash,
} from "../domain/preparation-rules";
import {
  preparationAudit,
  assertOfPreparationReady,
  evaluateOfPreparation,
} from "./production-preparation.repository";
import { generateSelfInspectionTx } from "./self-inspection.repository";
import { createConsolidationSurplusComponents } from "./consolidation-components.repository";
import {
  previewConsolidationMaterialTx,
  transferConsolidationMaterialTx,
} from "./consolidation-material.repository";
import { restoreConsolidationHoldsTx } from "./consolidation-material-holds.repository";
import { readMaterialOriginPolicyTx } from './of-material-policy.repository';
import { readOfDossierTx } from './of-dossier.repository';
import type { AuditContext } from "./production.repository";
import { assertNoActiveMachiningGroups } from "./machining-group-guards.repository";
import type { ConsolidationRequest } from "../validators/production-workbench.validators";

type Db = Pick<PoolClient, "query">;
async function assertConsolidationEnabled(tx: Db) {
  const flag = (
    await tx.query<{ enabled: boolean }>(
      `SELECT enabled FROM public.app_feature_flags WHERE key='PRODUCTION_CONSOLIDATION'`,
    )
  ).rows[0];
  if (!flag?.enabled)
    throw new HttpError(
      409,
      "CONSOLIDATION_DISABLED",
      "Le regroupement de production n’est pas encore activé.",
    );
}
async function readSources(
  tx: Db,
  request: ConsolidationRequest,
  lock: boolean,
) {
  const ids = request.sources.map((s) => s.of_id).sort((a, b) => a - b);
  if (lock)
    await tx.query(
      "SELECT id FROM public.ordres_fabrication WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE",
      [ids],
    );
  const sources = (
    await tx.query<ConsolidationSource>(
      `SELECT o.id::bigint::int AS id,o.numero,o.priority::text,o.client_id,o.article_id::text,upper(btrim(article.unite)) AS unit,o.piece_technique_id::text,o.piece_technique_version_id::text,
    o.technical_snapshot_sha256,o.technical_snapshot,o.quantite_lancee::float8,o.quantite_bonne::float8,o.quantite_rebut::float8,o.statut::text,o.technical_readiness,
    o.updated_at::text,o.planning_wait_started_at::text,o.date_fin_prevue::text,
        ${consolidationDueDate("o")}::text AS delivery_due_date,o.parent_of_id::bigint::int,o.root_of_id::bigint::int,
    (SELECT execution.result->'industrial_proposal'
       FROM public.industrial_proposal_executions execution
      WHERE execution.target_type='OF' AND execution.target_id=o.id::text
        AND execution.status='EXECUTED' AND execution.action='MAKE'
        AND execution.result->'industrial_proposal'->>'coverage_semantics'='GOOD_OUTPUT_V1'
      ORDER BY execution.created_at DESC,execution.id DESC LIMIT 1) AS industrial_semantics,
    (SELECT count(*)::int FROM public.planning_events e WHERE (e.of_id=o.id OR e.of_operation_id IN(SELECT id FROM public.of_operations WHERE of_id=o.id)) AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS planned_count,
    (SELECT count(*)::int FROM public.of_operations op WHERE op.of_id=o.id AND op.status::text<>'CANCELLED'
      AND ${committedOperationSql('op','o')}) AS committed_count,
    (SELECT count(*)::int FROM public.of_operations op WHERE op.of_id=o.id AND op.status::text NOT IN ('TODO','READY')) AS started_count,
    EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id=o.id AND a.state='ACTIVE') AS covered,
    EXISTS(SELECT 1 FROM public.production_consolidations c WHERE c.producer_of_id=o.id) AS producer
    FROM public.ordres_fabrication o JOIN public.articles article ON article.id=o.article_id WHERE o.id=ANY($1::bigint[]) ORDER BY o.id`,
      [ids],
    )
  ).rows;
  if (sources.length !== ids.length)
    throw new HttpError(
      404,
      "OF_NOT_FOUND",
      "Un OF sélectionné est introuvable.",
    );
  for (const s of sources)
    if (
      !sameOfVersion(s.updated_at, request.sources.find((r) => r.of_id === s.id)!.expected_updated_at)
    )
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        `${s.numero} a changé. Rechargez l’aperçu.`,
      );
  return sources;
}
async function previewTx(tx: Db, request: ConsolidationRequest, lock = false) {
  await assertConsolidationEnabled(tx);
  const sources = await readSources(tx, request, lock);
  const sourceIds = sources.map(source => source.id);
  await assertNoActiveMachiningGroups(tx, sourceIds);
  if (await shortfallSchemaAvailable(tx)) {
    const assigned = (await tx.query<{ present: boolean }>(`SELECT EXISTS(
      SELECT 1 FROM public.production_shortfall_assignments
      WHERE target_of_id=ANY($1::bigint[])) AS present`, [sourceIds])).rows[0]?.present;
    if (assigned) throw new HttpError(409, "OF_SHORTFALL_ASSIGNED",
      "Un OF retenu comme reprise de reliquat ne peut pas être regroupé.");
  }
  if (request.producer_of_id) return previewExistingSurplusTx(tx, request, sources, lock);
  const plan = buildConsolidationPlan(sources, request.surplus_quantity);
  const ids=sources.map(s=>s.id);
  const stockEngaged=(await tx.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.stock_reservations r
      LEFT JOIN public.of_material_needs n ON n.id=r.material_need_id
      WHERE (r.of_id=ANY($1::bigint[]) OR (r.source_type='OF' AND r.source_id=ANY($2::text[])))
        AND (n.need_kind='MATIERE' OR (n.id IS NULL AND r.of_component_requirement_id IS NULL
          AND EXISTS(SELECT 1 FROM public.articles_matiere m WHERE m.article_id=r.article_id)))
        AND r.status IN ('ACTIVE','CONSUMED')) OR EXISTS(SELECT 1 FROM public.production_material_debits WHERE of_id=ANY($1::bigint[])) AS present`,
    [ids,ids.map(String)])).rows[0].present;
  const material=stockEngaged ? await previewConsolidationMaterialTx(tx,ids,plan.quantity,lock) : null;
  // Do not duplicate open purchasing commitments from the sources. New OFs
  // without commitments carry their technical needs into the future producer.
  const openSupply=(await tx.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne_besoin b
      JOIN public.commande_fournisseur_ligne l ON l.id=b.ligne_id AND l.statut_ligne='ACTIVE'
      JOIN public.commande_fournisseur c ON c.id=l.commande_id AND c.statut NOT IN ('ANNULEE','CLOTUREE')
      WHERE b.besoin_of_id=ANY($1::bigint[]) AND NOT b.annule AND b.besoin_type='OF_MATERIAL')
      OR EXISTS(SELECT 1 FROM public.of_customer_material_calls c JOIN public.of_material_needs n ON n.id=c.need_id
        WHERE n.of_id=ANY($1::bigint[]) AND c.status<>'CANCELLED') AS present`,[ids])).rows[0].present;
  if (openSupply) throw new HttpError(409,'CONSOLIDATION_MATERIAL_COMMITTED','Rapprochez les achats et les appels matière déjà affectés aux OF sources avant de les regrouper.');
  const load = (
    await tx.query<{ producer_minutes: number; separate_minutes: number }>(
      `SELECT (SELECT COALESCE(sum(${PLANNED_OPERATION_DURATION_MINUTES_SQL}),0)::int FROM public.of_operations op CROSS JOIN (SELECT $2::numeric AS quantite_lancee) o WHERE op.of_id=$1) AS producer_minutes,
    (SELECT COALESCE(sum(${PLANNED_OPERATION_DURATION_MINUTES_SQL}),0)::int FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id WHERE o.id=ANY($3::bigint[])) AS separate_minutes`,
      [sources[0].id, plan.quantity, sources.map((s) => s.id)],
    )
  ).rows[0];
  return {
    ...plan,
    material,
    workload: load,
    preview_hash: sourceHash({
      request,
      sources: sources.map((s) => ({
        id: s.id,
        updated_at: s.updated_at,
        hash: s.technical_snapshot_sha256,
      })),
      plan,
      material,
    }),
    sources, existing_producer: null,
  };
}

async function previewExistingSurplusTx(tx: Db, request: ConsolidationRequest, sources: ConsolidationSource[], lock: boolean) {
  const producer = sources.find(s=>s.id===request.producer_of_id)!;
  const recipient = sources.find(s=>s.id!==producer.id)!;
  const fail = (message: string) => new HttpError(409, 'CONSOLIDATION_EXISTING_SURPLUS', message);
  if (!['BROUILLON','PLANIFIE'].includes(producer.statut) || !producer.committed_count || recipient.statut!=='BROUILLON' || recipient.planned_count>0 || recipient.committed_count)
    throw fail('Choisissez un producteur déjà planifié et une demande qui n’est pas encore planifiée.');
  for (const source of sources) {
    if (source.parent_of_id!==null || source.covered || source.producer || source.technical_readiness!=='VALIDATED' ||
        source.started_count>0 || source.quantite_bonne>0 || source.quantite_rebut>0 || !source.technical_snapshot_sha256 ||
        source.technical_snapshot_sha256!==producer.technical_snapshot_sha256 || source.piece_technique_version_id!==producer.piece_technique_version_id ||
        !source.client_id || source.client_id!==producer.client_id || source.article_id!==producer.article_id)
      throw fail('Les deux OF doivent être préparés, compatibles et sans fabrication commencée.');
    if ((await readOfDossierTx(tx,source.id)).status!=='COMPLETE')
      throw fail(`Validez le dossier de ${source.numero} avant de rattacher la livraison.`);
  }
  const ids = sources.map(s=>s.id);
  if (lock) {
    await tx.query(`SELECT c.id FROM public.commande_client c WHERE c.id IN
      (SELECT o.commande_id FROM public.ordres_fabrication o WHERE o.id=ANY($1::bigint[])) ORDER BY c.id FOR UPDATE`,[ids]);
    await tx.query(`SELECT l.id FROM public.commande_ligne l WHERE l.id IN
      (SELECT o.commande_ligne_id FROM public.ordres_fabrication o WHERE o.id=ANY($1::bigint[])) ORDER BY l.id FOR UPDATE`,[ids]);
    await tx.query(`SELECT a.id FROM public.commande_ligne_affaire_allocation a WHERE a.commande_ligne_id IN
      (SELECT o.commande_ligne_id FROM public.ordres_fabrication o WHERE o.id=ANY($1::bigint[])) ORDER BY a.id FOR UPDATE`,[ids]);
  }
  const deliveries = (await tx.query<{ of_id:number; id:string; affaire_id:number; reference:string; required:number; due_date:string|null; line_id:string }>(`SELECT
      o.id::int AS of_id,a.id::text,a.livraison_affaire_id::int AS affaire_id,f.reference,
      a.qty_to_produce::float8 AS required,COALESCE(promised.due_date,l.delai_client)::text AS due_date,l.id::text AS line_id
    FROM public.ordres_fabrication o JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
    JOIN public.commande_client c ON c.id=l.commande_id AND c.id=o.commande_id AND c.order_type<>'INTERNE'
    JOIN public.commande_ligne_affaire_allocation a ON a.commande_ligne_id=l.id
      AND o.affaire_id IN (a.livraison_affaire_id,a.production_affaire_id)
    JOIN public.affaire f ON f.id=a.livraison_affaire_id AND f.statut::text NOT IN ('ANNULE','ANNULEE','CANCELLED')
    LEFT JOIN LATERAL (SELECT min(COALESCE(p.due_date,r.initial_due_date)) AS due_date
      FROM public.delivery_promise_roots r LEFT JOIN public.delivery_promise_parts p ON p.root_id=r.id AND p.retired_at IS NULL
      WHERE r.allocation_id=a.id) promised ON c.ar_sent_at IS NOT NULL
    WHERE o.id=ANY($1::bigint[]) AND l.article_id=o.article_id AND c.client_id=o.client_id ORDER BY a.id`,[ids])).rows;
  const own = deliveries.find(d=>d.of_id===producer.id), delivery = deliveries.find(d=>d.of_id===recipient.id);
  if (deliveries.length!==2 || !own || !delivery || own.line_id===delivery.line_id || delivery.required<=0)
    throw fail('Il faut deux besoins de livraison distincts et identifiés pour ce regroupement.');
  const commitments = (await tx.query<{ present:boolean }>(`SELECT
    EXISTS(SELECT 1 FROM public.stock_reservations r WHERE r.of_id=$1 AND
      (r.source_type='OF' OR r.material_need_id IS NOT NULL OR r.of_component_requirement_id IS NOT NULL)
      AND r.status IN ('ACTIVE','CONSUMED'))
    OR EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne l JOIN public.commande_fournisseur c ON c.id=l.commande_id
        WHERE c.statut NOT IN ('ANNULEE','CLOTUREE') AND l.statut_ligne='ACTIVE' AND (l.of_id=$1 OR EXISTS(
          SELECT 1 FROM public.commande_fournisseur_ligne_besoin b WHERE b.ligne_id=l.id AND b.besoin_of_id=$1 AND NOT b.annule)))
    OR EXISTS(SELECT 1 FROM public.of_customer_material_calls c JOIN public.of_material_needs n ON n.id=c.need_id
        WHERE n.of_id=$1 AND c.status<>'CANCELLED')
    OR EXISTS(SELECT 1 FROM public.ordres_fabrication o WHERE o.parent_of_id=$1 AND o.statut<>'ANNULE')
    OR EXISTS(SELECT 1 FROM public.of_receipts WHERE of_id=ANY($2::bigint[])) AS present`,[recipient.id,ids])).rows[0];
  if (commitments.present) throw fail('L’OF à couvrir a déjà engagé de la matière, une sous-pièce ou une réception.');
  let projected = producer.quantite_lancee;
  if (producer.industrial_semantics != null) {
    sourceCommercialQuantity(producer); // Validate the frozen yield contract before reusing it.
    projected = frozenYieldGoodOutputNumber({launched:producer.quantite_lancee,unit:producer.unit,
      yieldPercent:(producer.industrial_semantics as {yield_percent:number|string}).yield_percent});
  }
  if (delivery.required>sourceCommercialQuantity(recipient)) throw fail('Le besoin restant dépasse déjà la quantité conforme de l’OF à couvrir.');
  const free = quantity(Math.max(0,projected-own.required));
  if (delivery.required>free) throw fail(`Quantité disponible sur ${producer.numero} : ${free}. Besoin à couvrir : ${delivery.required}.`);
  const existing_producer = { id:producer.id, numero:producer.numero, own, delivery, free };
  return { quantity:producer.quantite_lancee, demand_quantity:quantity(own.required+delivery.required),
    surplus_quantity:quantity(free-delivery.required), planning_wait_started_at:producer.planning_wait_started_at,
    allocations:[{source_of_id:recipient.id,numero:recipient.numero,quantity:delivery.required,launched_quantity:recipient.quantite_lancee,
      due_date:delivery.due_date,parent_of_id:null,root_of_id:recipient.root_of_id}], material:null, workload:null,
    preview_hash:sourceHash({ request, existing_producer, free, projected, sources }), sources, existing_producer };
}
export async function repoPreviewConsolidation(request: ConsolidationRequest) {
  return previewTx(pool, request);
}

export async function repoCreateConsolidation(
  input: {
    request: ConsolidationRequest;
    idempotency_key: string;
    preview_hash: string;
  },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    // The advisory lock serialises identical retries before the unique insert.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `consolidation:${input.idempotency_key}`,
    ]);
    const requestHash = sourceHash(input.request);
    const prior = (
      await tx.query<{
        id: string;
        producer_of_id: number;
        request_hash: string;
        state: string;
      }>(
        `SELECT id::text,producer_of_id::bigint::int,request_hash,state FROM public.production_consolidations WHERE idempotency_key=$1::uuid`,
        [input.idempotency_key],
      )
    ).rows[0];
    if (prior) {
      if (prior.request_hash !== requestHash)
        throw new HttpError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "Cette clé correspond à un autre regroupement.",
        );
      return { ...prior, idempotent_replay: true };
    }
    await tx.query(
      "SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE",
    );
    const preview = await previewTx(tx, input.request, true);
    if (preview.preview_hash !== input.preview_hash)
      throw new HttpError(
        409,
        "CONSOLIDATION_PREVIEW_CHANGED",
        "L’aperçu a changé. Recalculez le regroupement.",
      );
    if (preview.existing_producer) {
      const { id:producerId, numero, own, delivery } = preview.existing_producer;
      const recipient = preview.sources.find(s=>s.id===delivery.of_id)!;
      const group = (await tx.query<{id:string}>(`INSERT INTO public.production_consolidations
        (producer_of_id,idempotency_key,request_hash,surplus_quantity,reason,created_by,quantity_semantics,producer_own_quantity)
        VALUES($1,$2::uuid,$3,$4,$5,$6,'EXISTING_SURPLUS_V1',$7) RETURNING id::text`,
      [producerId,input.idempotency_key,requestHash,preview.surplus_quantity,input.request.reason,audit.user_id,own.required])).rows[0];
      await tx.query(`INSERT INTO public.production_consolidation_allocations(consolidation_id,source_of_id,quantity,due_date,source_updated_at)
        VALUES($1::uuid,$2,$3,$4::date,$5::timestamptz)`,[group.id,recipient.id,delivery.required,delivery.due_date,recipient.updated_at]);
      await tx.query('UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2 WHERE id=$1',[recipient.id,audit.user_id]);
      await preparationAudit(tx,audit,recipient.id,'production.consolidation.cover',{consolidation_id:group.id,producer_of_id:producerId,allocated_good_quantity:delivery.required});
      await preparationAudit(tx,audit,producerId,'production.consolidation.use_surplus',{consolidation_id:group.id,delivery,free_after:preview.surplus_quantity});
      return {id:group.id,producer_of_id:producerId,numero,quantity:preview.quantity,demand_quantity:preview.demand_quantity,
        surplus_quantity:preview.surplus_quantity,idempotent_replay:false};
    }
    for (const s of preview.sources) await assertOfPreparationReady(tx, s.id);
    const first = preview.sources[0];
    const maximumMaterialOrigins = preview.material?.policy.maximumLots ??
      (await readMaterialOriginPolicyTx(tx,preview.sources.map(source=>source.id))).maximumLots;
    const firstEvaluation = await evaluateOfPreparation(tx, first.id);
    const currentTechnical = await loadApplicableTechnicalSnapshot(
      tx,
      first.piece_technique_id,
      {
        pinned_version_id: first.piece_technique_version_id,
        preparation_evidence: firstEvaluation.sources,
      },
    );
    if (currentTechnical.sha256 !== first.technical_snapshot_sha256)
      throw new HttpError(
        409,
        "CONSOLIDATION_DEFINITION_CHANGED",
        "La définition applicable diffère des OF sélectionnés. Révisez les OF avant regroupement.",
      );
    const snapshot = first.technical_snapshot as { gamme?: { id?: string } };
    const producerId = Number(
      (
        await tx.query<{ id: string }>(
          `SELECT nextval(pg_get_serial_sequence('public.ordres_fabrication','id'))::text AS id`,
        )
      ).rows[0].id,
    );
    const numero = await generateTransactionalBusinessCode(tx, {
      prefix: "OF",
    });
    await tx.query(
      `INSERT INTO public.ordres_fabrication(id,numero,article_id,client_id,piece_technique_id,piece_technique_version_id,
      technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,technical_readiness,technical_preparation,preparation_rules_version,
      quantite_lancee,statut,priority,root_of_id,generation_level,structure_path,quantity_per_parent,quantity_cumulative,planning_wait_started_at,date_fin_prevue,notes,created_by,updated_by,material_origin_limit)
      VALUES($1::bigint,$2,$3::uuid,$4,$5::uuid,$6::uuid,$7::jsonb,$8,now(),'VALIDATED',jsonb_build_object('consolidation',true),$16,
      $9,'BROUILLON',$14::of_priority,$1::bigint,0,($1::bigint)::text,1,1,$10::timestamptz,$11::date,$12,$13,$13,$15)`,
      [
        producerId,
        numero,
        first.article_id,
        first.client_id,
        first.piece_technique_id,
        first.piece_technique_version_id,
        JSON.stringify(first.technical_snapshot),
        first.technical_snapshot_sha256,
        preview.quantity,
        preview.planning_wait_started_at,
        preview.allocations
          .map((a) => a.due_date)
          .filter(Boolean)
          .sort()[0] ?? null,
        input.request.reason,
        audit.user_id,
        [...preview.sources].sort(
          (a, b) =>
            ["LOW", "NORMAL", "HIGH", "CRITICAL"].indexOf(
              b.priority ?? "NORMAL",
            ) -
            ["LOW", "NORMAL", "HIGH", "CRITICAL"].indexOf(
              a.priority ?? "NORMAL",
            ),
        )[0].priority ?? "NORMAL",
        maximumMaterialOrigins,
        PREPARATION_RULES_VERSION,
      ],
    );
    await tx.query(
      "INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2::uuid,$3::jsonb,$4,$5)",
      [
        producerId,
        first.piece_technique_version_id,
        JSON.stringify(first.technical_snapshot),
        first.technical_snapshot_sha256,
        audit.user_id,
      ],
    );
    // Copying from the live gamme would silently change an older validated source.
    // The snapshot is compared with current source operations before this call.
    if (!snapshot.gamme?.id)
      throw new HttpError(
        422,
        "CONSOLIDATION_GAMME_MISSING",
        "La gamme figée est absente.",
      );
    const operationCount = await copyPieceOperationsToOf(tx, {
      of_id: producerId,
      piece_technique_id: first.piece_technique_id,
      gamme_id: snapshot.gamme.id,
      excluded_operations: currentTechnical.excluded_operations,
    });
    if (!operationCount)
      throw new HttpError(
        422,
        "CONSOLIDATION_GAMME_MISSING",
        "La gamme ne contient aucune opération.",
      );
    const group = (
      await tx.query<{ id: string }>(
        `INSERT INTO public.production_consolidations(producer_of_id,idempotency_key,request_hash,surplus_quantity,reason,created_by,quantity_semantics)
      VALUES($1,$2::uuid,$3,$4,$5,$6,$7) RETURNING id::text`,
        [
          producerId,
          input.idempotency_key,
          requestHash,
          input.request.surplus_quantity,
          input.request.reason,
          audit.user_id,
          preview.sources.some(source => source.industrial_semantics != null) ? "GOOD_OUTPUT_V1" : "LEGACY_ALLOCATION_V1",
        ],
      )
    ).rows[0];
    if (preview.material) await transferConsolidationMaterialTx(
      tx,
      group.id,
      producerId,
      preview.material,
      audit,
    );
    for (const s of preview.sources) {
      // Requirements and their reservations follow the physical producer.
      // The commercial source and its child genealogy remain traceable.
      await tx.query(
        `INSERT INTO public.production_consolidation_component_transfers(consolidation_id,requirement_id,source_of_id)
        SELECT $1::uuid,id,consuming_of_id FROM public.of_component_requirements WHERE consuming_of_id=$2 AND status<>'CANCELLED'`,
        [group.id, s.id],
      );
      await tx.query(
        `UPDATE public.of_component_requirements SET consuming_of_id=$1,updated_at=now() WHERE consuming_of_id=$2 AND status<>'CANCELLED'`,
        [producerId, s.id],
      );
      await tx.query(
        `UPDATE public.stock_reservations SET of_id=$1,updated_at=now(),updated_by=$3 WHERE of_id=$2 AND of_component_requirement_id IN(SELECT requirement_id FROM public.production_consolidation_component_transfers WHERE consolidation_id=$4::uuid) AND status='ACTIVE'`,
        [producerId, s.id, audit.user_id, group.id],
      );
      await tx.query(
        `INSERT INTO public.production_consolidation_allocations(consolidation_id,source_of_id,quantity,due_date,source_updated_at)
        VALUES($1::uuid,$2,$3,$4::date,$5::timestamptz)`,
        [
          group.id,
          s.id,
          preview.allocations.find((a) => a.source_of_id === s.id)!.quantity,
          preview.allocations.find((a) => a.source_of_id === s.id)!.due_date,
          s.updated_at,
        ],
      );
      await tx.query(
        "UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2 WHERE id=$1",
        [s.id, audit.user_id],
      );
      await preparationAudit(
        tx,
        audit,
        s.id,
        "production.consolidation.cover",
        {
          consolidation_id: group.id,
          producer_of_id: producerId,
          launched_quantity: s.quantite_lancee,
          allocated_good_quantity: preview.allocations.find(
            (a) => a.source_of_id === s.id,
          )!.quantity,
        },
      );
    }
    await createConsolidationSurplusComponents(
      tx,
      {
        group_id: group.id,
        producer_id: producerId,
        piece_id: first.piece_technique_id,
        version_id: first.piece_technique_version_id!,
        client_id: first.client_id,
        surplus: input.request.surplus_quantity,
        snapshot: first.technical_snapshot,
      },
      audit,
    );
    // The surplus input is a physical launch quantity.  It is intentionally
    // not an additional commercial promise: only the source allocations are
    // guaranteed good output until an actual receipt exists in stock.
    if (preview.sources.some(source => source.industrial_semantics != null)) {
      await tx.query(
        `UPDATE public.ordres_fabrication
            SET technical_preparation=technical_preparation||jsonb_build_object(
              'consolidation_good_output',jsonb_build_object(
                'coverage_semantics','CONSOLIDATION_GOOD_OUTPUT_V1',
                'allocated_good_quantity',$2::numeric,
                'raw_surplus_quantity',$3::numeric))
          WHERE id=$1`,
        [producerId, preview.demand_quantity, input.request.surplus_quantity],
      );
    }
    const producerEvaluation = await evaluateOfPreparation(tx, producerId);
    await tx.query(
      `INSERT INTO public.of_stock_reviews(of_id,source_hash,decision,reason,reviewed_by) VALUES($1,$2,'NO_REUSE',$3,$4)`,
      [
        producerId,
        producerEvaluation.stock_hash,
        `Regroupement validé : besoins déjà nets de stock. ${input.request.reason}`,
        audit.user_id,
      ],
    );
    // Optional execution documents must not prevent a technically complete OF
    // from being planned. Their execution gates remain mandatory before start.
    let prepared = await assertOfPreparationReady(tx, producerId);
    if (
      prepared.sources.quality_plan &&
      prepared.sources.characteristics.length
    )
      prepared = await generateSelfInspectionTx(
        tx,
        producerId,
        prepared.of.updated_at,
        audit,
      );
    await tx.query(
      `UPDATE public.ordres_fabrication SET technical_preparation=technical_preparation||jsonb_build_object('prepared_source_hash',$2::text),technical_validated_at=now(),technical_validated_by=$3 WHERE id=$1`,
      [producerId, prepared.source_hash, audit.user_id],
    );
    await preparationAudit(
      tx,
      audit,
      producerId,
      "production.consolidation.create",
      {
        consolidation_id: group.id,
        ...preview,
        sources: preview.sources.map((s) => s.id),
      },
    );
    return {
      id: group.id,
      producer_of_id: producerId,
      numero,
      quantity: preview.quantity,
      demand_quantity: preview.demand_quantity,
      surplus_quantity: preview.surplus_quantity,
      idempotent_replay: false,
    };
  });
}

export async function repoGetConsolidation(id: string) {
  const group = (
    await pool.query(
      `SELECT c.*,o.numero,o.quantite_lancee::float8 AS launched_quantity,
    COALESCE((SELECT sum(a.quantity)::float8 FROM public.production_consolidation_allocations a WHERE a.consolidation_id=c.id AND a.state='ACTIVE'),0)::float8 AS allocated_good_quantity,
    o.updated_at::text AS producer_updated_at,o.statut::text AS producer_status,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'source_of_id',a.source_of_id,'numero',s.numero,'quantity',a.quantity,'launched_quantity',s.quantite_lancee,'received_quantity',a.received_quantity,
      'replacement_received',least(greatest(0,a.quantity-a.received_quantity),COALESCE((
        SELECT sum(credit.quantity)
        FROM public.production_shortfall_assignments assignment
        JOIN public.production_shortfall_receipt_credits credit ON credit.assignment_id=assignment.id
        WHERE assignment.finished_of_id=c.producer_of_id AND assignment.demand_of_id=a.source_of_id
      ),0)),
      'due_date',priority.due_date,'state',a.state) ORDER BY priority.due_date NULLS LAST,a.source_of_id)
      FROM public.production_consolidation_allocations a JOIN public.ordres_fabrication s ON s.id=a.source_of_id
       CROSS JOIN LATERAL (SELECT ${consolidationDueDate("s","a")} AS due_date) priority
       WHERE a.consolidation_id=c.id),'[]'::jsonb) AS allocations
    FROM public.production_consolidations c JOIN public.ordres_fabrication o ON o.id=c.producer_of_id WHERE c.id=$1::uuid`,
      [id],
    )
  ).rows[0];
  if (!group)
    throw new HttpError(
      404,
      "CONSOLIDATION_NOT_FOUND",
      "Regroupement introuvable.",
    );
  return group;
}

export async function repoDissolveConsolidation(
  id: string,
  body: { expected_updated_at: string; reason: string },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    await tx.query(
      "SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE",
    );
    // Use the same OF-before-reservation lock order as starts and regrouping.
    await tx.query(
      `SELECT o.id FROM public.ordres_fabrication o WHERE o.id IN (
      SELECT producer_of_id FROM public.production_consolidations WHERE id=$1::uuid
      UNION SELECT source_of_id FROM public.production_consolidation_allocations WHERE consolidation_id=$1::uuid
      UNION SELECT unnest(surplus_of_ids)::bigint FROM public.production_consolidations WHERE id=$1::uuid)
      ORDER BY o.id FOR UPDATE`,
      [id],
    );
    const group = (
      await tx.query<{
        producer_of_id: number;
        state: string;
        quantity_semantics:string;
        surplus_of_ids: string[];
      }>(
        "SELECT producer_of_id::bigint::int,state,surplus_of_ids,quantity_semantics FROM public.production_consolidations WHERE id=$1::uuid FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (!group)
      throw new HttpError(
        404,
        "CONSOLIDATION_NOT_FOUND",
        "Regroupement introuvable.",
      );
    if (group.state === "DISSOLVED")
      return { id, state: "DISSOLVED", idempotent_replay: true };
    if (group.quantity_semantics==='EXISTING_SURPLUS_V1')
      throw new HttpError(409,'CONSOLIDATION_ENGAGED','Le producteur a un planning engagé. Révisez la couverture des affaires avec le planificateur.');
    const producer = (
      await tx.query<{
        updated_at: string;
        statut: string;
        quantite_bonne: number;
        quantite_rebut: number;
      }>(
        "SELECT updated_at::text,statut::text,quantite_bonne,quantite_rebut FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",
        [group.producer_of_id],
      )
    ).rows[0];
    if (!sameOfVersion(producer.updated_at, body.expected_updated_at))
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "Le producteur a changé. Rechargez le dossier.",
      );
    const engaged = (
      await tx.query<{ engaged: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM public.planning_events WHERE (of_id=$1 OR of_operation_id IN(SELECT id FROM public.of_operations WHERE of_id=$1)) AND archived_at IS NULL AND status<>'CANCELLED')
      OR EXISTS(SELECT 1 FROM public.of_operations WHERE of_id=$1 AND status::text NOT IN ('TODO','READY'))
      OR EXISTS(SELECT 1 FROM public.production_consolidation_allocations WHERE consolidation_id=$2::uuid AND received_quantity>0)
      OR EXISTS(SELECT 1 FROM public.stock_reservations WHERE of_id=$1 AND status IN ('ACTIVE','CONSUMED') AND (status='CONSUMED' OR qty_consumed>0 OR
        (id NOT IN(SELECT reservation_id FROM public.production_consolidation_material_transfers WHERE consolidation_id=$2::uuid
          UNION SELECT producer_reservation_id FROM public.production_consolidation_material_holds WHERE consolidation_id=$2::uuid)
         AND (of_component_requirement_id IS NULL OR of_component_requirement_id NOT IN(SELECT requirement_id FROM public.production_consolidation_component_transfers WHERE consolidation_id=$2::uuid))))) AS engaged`,
        [group.producer_of_id, id],
      )
    ).rows[0].engaged;
    if (
      producer.statut !== "BROUILLON" ||
      Number(producer.quantite_bonne) > 0 ||
      Number(producer.quantite_rebut) > 0 ||
      engaged
    )
      throw new HttpError(
        409,
        "CONSOLIDATION_ENGAGED",
        "Le regroupement est engagé. Corrigez son reliquat par une révision contrôlée.",
      );
    const extraIds = group.surplus_of_ids.map(Number);
    const extraEngaged = (
      await tx.query(
        `SELECT 1 FROM public.ordres_fabrication o WHERE o.id=ANY($1::bigint[]) AND (o.statut<>'BROUILLON' OR o.quantite_bonne>0 OR o.quantite_rebut>0
      OR EXISTS(SELECT 1 FROM public.planning_events e LEFT JOIN public.of_operations op ON op.id=e.of_operation_id WHERE COALESCE(op.of_id,e.of_id)=o.id AND e.archived_at IS NULL AND e.status<>'CANCELLED')
      OR EXISTS(SELECT 1 FROM public.stock_reservations r WHERE r.of_id=o.id AND r.status IN ('ACTIVE','CONSUMED'))) LIMIT 1`,
        [extraIds],
      )
    ).rows[0];
    if (extraEngaged)
      throw new HttpError(
        409,
        "CONSOLIDATION_SURPLUS_ENGAGED",
        "Un composant du stock supplémentaire est déjà engagé. Révisez son reliquat avant dissolution.",
      );
    await tx.query(
      `UPDATE public.of_component_requirements SET status='CANCELLED',updated_at=now() WHERE (consuming_of_id=$1 OR consuming_of_id=ANY($2::bigint[])) AND id NOT IN(SELECT requirement_id FROM public.production_consolidation_component_transfers WHERE consolidation_id=$3::uuid)`,
      [group.producer_of_id, extraIds, id],
    );
    await tx.query(
      `UPDATE public.ordres_fabrication SET statut='ANNULE',updated_at=now(),updated_by=$2 WHERE id=ANY($1::bigint[])`,
      [extraIds, audit.user_id],
    );
    await tx.query(
      `UPDATE public.stock_reservations r SET of_id=t.source_of_id,updated_at=now(),updated_by=$2 FROM public.production_consolidation_component_transfers t WHERE t.consolidation_id=$1::uuid AND r.of_component_requirement_id=t.requirement_id AND r.status='ACTIVE'`,
      [id, audit.user_id],
    );
    await restoreConsolidationHoldsTx(tx, id, group.producer_of_id, audit);
    await tx.query(
      `UPDATE public.stock_reservations r SET of_id=t.source_of_id,source_id=t.source_of_id::text,
      material_need_id=t.source_need_id,updated_at=now(),updated_by=$2 FROM public.production_consolidation_material_transfers t
       WHERE t.consolidation_id=$1::uuid AND t.producer_reservation_id IS NULL
         AND r.id=t.reservation_id AND r.status='ACTIVE' AND r.qty_consumed=0`,
      [id, audit.user_id],
    );
    await tx.query(
      "UPDATE public.of_material_needs SET superseded_at=now(),updated_at=now(),updated_by=$2 WHERE of_id=$1 AND superseded_at IS NULL",
      [group.producer_of_id, audit.user_id],
    );
    await tx.query(
      `UPDATE public.of_component_requirements r SET consuming_of_id=t.source_of_id,updated_at=now() FROM public.production_consolidation_component_transfers t WHERE t.consolidation_id=$1::uuid AND r.id=t.requirement_id`,
      [id],
    );
    const sources = (
      await tx.query<{ source_of_id: number }>(
        `UPDATE public.production_consolidation_allocations SET state='CANCELLED' WHERE consolidation_id=$1::uuid RETURNING source_of_id::bigint::int`,
        [id],
      )
    ).rows;
    await tx.query(
      `UPDATE public.production_consolidations SET state='DISSOLVED',dissolved_at=now(),dissolved_by=$2,dissolution_reason=$3 WHERE id=$1::uuid`,
      [id, audit.user_id, body.reason],
    );
    await tx.query(
      `UPDATE public.ordres_fabrication SET statut='ANNULE',updated_at=now(),updated_by=$2 WHERE id=$1`,
      [group.producer_of_id, audit.user_id],
    );
    for (const s of sources)
      await preparationAudit(
        tx,
        audit,
        s.source_of_id,
        "production.consolidation.restore",
        { consolidation_id: id, reason: body.reason },
      );
    await preparationAudit(
      tx,
      audit,
      group.producer_of_id,
      "production.consolidation.dissolve",
      { consolidation_id: id, reason: body.reason },
    );
    return { id, state: "DISSOLVED", idempotent_replay: false };
  });
}
