import { blankOrigin, readSharedFeed, readSharedLink } from "./shared-blank.repository";
import type { BlankOrigin } from "../domain/shared-blank";
import { compatibleSubcontractVersionsSql } from "../../subcontract/subcontract-version.sql";
import { readReworkSheet, reworkRoute, verifyRework, type ReworkTicket } from "./index-rework-route";
import { readIndexStock, readIndexDestinations } from "./index-stock.repository";
import { isManualRework, type ReworkCentre } from "../domain/manual-rework";
import { RETURN_AWARE_STOCK_SQL } from "../../stock/repository/customer-return-availability.sql";
import { pieceOperationSource, operationPackagingSql, operationProgramsSql, operationTimeOriginSql } from "../../gammes/repository/workshop-settings.sql";
import { linkPublishedInspection, type InspectionBeforePublication, type InspectionPublication } from "../domain/inspection-publication";
import {readProcurementWarningsTx} from '../../planning/repository/planning-procurement-readiness';
import { applicableBomScopeSql } from "../../pieces-techniques/repository/bom-version-scope.sql";
import { prepareOperationResources } from './workstation-defaults.repository';
import { projectSupplierManufacturingPreparation } from '../domain/supplier-manufacturing-preparation';
import { readSymmetricOfMemberTx } from './symmetric-of-split.repository';
import { readGammePublicationBlockersTx } from "../../gammes/repository/gamme-operations.repository";
import { needsProgramming, programmingPreparationCurrent, programmingSourceHash, type ProgrammingPreparation } from '../domain/operation-programming';
import { effectivePreparationVersionSql } from "./effective-preparation-version.sql";
import { readImprovementReturns } from "./improvement-returns.repository";
import { importedInspection } from "../domain/imported-inspection";
import { inheritOperationProgramming, loadPreviousPreparation, type StockReview } from "./preparation-history.repository";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { precutPreparationCandidate } from "../domain/material-configuration-proposal";
import { lastCutMaterial } from "./last-cut-material.repository";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { enqueueProductionOfChanged } from "./production-realtime.repository";
import type { AuditContext } from "./production.repository";
import {
  evaluatePreparation,
  materialDecisionMode,
  preparationOperationIssues,
  isPreparationReady,
  preparationWarnings,
  programmingDecisionDefined,
  PREPARATION_RULES_VERSION,
  QUANTITY_CONFIRMATION_RULES_VERSION,
  preparationRulesVersion,
  sourceHash,
  type PreparationDecisions,
  type PreparationFacts,
  type PurchaseEvidence,
} from "../domain/preparation-rules";

type Db = Pick<PoolClient, "query">;
import { PROGRAMMING_ASSIGNEE_PREDICATE_SQL } from "./programming-assignee.sql";
export { PROGRAMMING_ASSIGNEE_PREDICATE_SQL } from "./programming-assignee.sql";

export async function usesPreparationRules(tx: Db, id?: number) {
  const result = await tx.query<{ enabled: boolean }>(
    `SELECT (EXISTS(SELECT 1 FROM public.app_feature_flags WHERE key='PRODUCTION_WORKBENCH' AND enabled)
    OR EXISTS(SELECT 1 FROM public.ordres_fabrication WHERE id=$1::bigint AND preparation_rules_version IS NOT NULL)) AS enabled`,
    [id ?? null],
  );
  return result.rows[0]?.enabled === true;
}

export async function assertOfPreparationReady(tx: Db, id: number, beforePublication?: InspectionBeforePublication) {
  // Lock the shared revision before evaluating, so edits cannot race the freeze.
  const of = await loadPreparationOrder(tx, id);
  if (of.version_id)
    await tx.query(
      "SELECT id FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE",
      [of.version_id],
    );
  const evaluation = await persistPreparationEvaluation(tx, id, beforePublication);
  if (!evaluation.ready)
    throw new HttpError(
      422,
      "OF_TECHNICAL_PREPARATION_INCOMPLETE",
      "Le dossier technique contient encore des actions à terminer.",
      {
        missing_sections: evaluation.items
          .filter((i) => i.status === "BLOCKED" || (i.required && i.status !== "READY"))
          .map((i) => i.key),
      },
    );
  return evaluation;
}
export type PreparationOrder = {
  id: number;
  numero: string;
  statut: string;
  technical_readiness: string;
  piece_technique_id: string;
  article_id: string | null;
  client_id: string | null;
  version_id: string | null;
  quantite_lancee: number;
  updated_at: string;
  technical_snapshot_sha256: string | null;
  preparation_rules_version: number | null;
  version_selection_mode?: "AUTO" | "MANUAL";
  technical_preparation?: {
    index_rework?: ReworkTicket;
    index_rework_child?: number;
    self_inspection_sheet_id?: string | null;
    self_inspection_publication?: InspectionPublication | null;
    selected_gamme_id?: string;
    manual_postes?: import("./workstation-defaults.repository").PreparedManualPostes;
    operation_programming?: Record<string, ProgrammingPreparation>;
    version_selection_mode?: "AUTO" | "MANUAL";
    execution_programming?: NonNullable<PreparationDecisions['programming']>;
    execution_quality?: Pick<TechnicalSources, 'quality_plan' | 'characteristics'>;
    inherited_stock_review?: StockReview;
  };
  technical_snapshot?: {
    documents?: TechnicalSources["documents"];
    achats?: TechnicalSources["purchases"];
    operations?: TechnicalSources["operations"];
    nomenclature?: TechnicalSources["components"];
    preparation_evidence?: TechnicalSources;
    preparation_decisions?: PreparationDecisions;
  };
};
// Missing prices use the legacy representation so existing draft fingerprints
// and matching inspection sheets survive the additive schema change.
export const TECHNICAL_PURCHASE_SNAPSHOT_SQL = `
  (to_jsonb(p) - 'forfait_ht' - 'minimum_facturation_ht' - 'alternative_article_ids' - 'planned_blank_count' - 'usable_blank_count')
  || jsonb_strip_nulls(jsonb_build_object('planned_blank_count',p.planned_blank_count,'usable_blank_count',p.usable_blank_count))
  || CASE WHEN cardinality(p.alternative_article_ids)>0 THEN jsonb_build_object('alternative_article_ids',p.alternative_article_ids) ELSE '{}'::jsonb END
  || jsonb_strip_nulls(jsonb_build_object('forfait_ht', p.forfait_ht, 'minimum_facturation_ht', p.minimum_facturation_ht))
`;

type TechnicalSources = {
  supplier_manufacturing_exclusions?: {purchases:string[];operations:string[]};
  symmetric_finishing?: { common_of_id:number; common_number:string };
  shared_blank_from?: BlankOrigin;
  improvement_returns?: number;
  version: {
    id: string;
    statut: string;
    is_current: boolean;
    manufacturing_mode: string;
    indice: string;
    indice_externe_original?: string | null;
    version_interne?: number | null;
    updated_at: string;
    effective?: boolean;
    date_effet?: string | null;
    document_requirements_frozen_at?: string | null;
  } | null;
  purchases: PurchaseEvidence[];
  documents: Array<{
    id: string;
    original_name?: string;
    mime_type?: string;
    version_id: string;
    role: string;
    sha256: string | null;
  }>;
  operations: Array<{
    id: string;
    phase?: number | null;
    machine_id?: string | null;
    machine_ids?: string[] | null;
    programmation_minutes?: number | null;
    poste_id?: string | null;
    designation: string;
    type_operation?: string | null;
    machine_family_code: string | null;
    cf_id: string | null;
    tp: number;
    tf_unit: number;
    numero_programme: string | null;
  }>;
  gamme: { id: string; statut: string; is_current: boolean } | null;
  components: Array<{
    id: string;
    quantite: number;
    child_piece_technique_id: string | null;
    child_article_id: string | null;
  }>;
  quality_plan: {
    id: string;
    code: string;
    version: number;
    label: string;
  } | null;
  characteristics: Array<Record<string, unknown>>;
  missing_documents: number;
  programming_task_valid: boolean;
};
/** Early OF snapshots nested only purchases under preparation_evidence. Do not
 * fill the other collections from today's PT or infer a new quality release.
 * An explicitly empty frozen collection takes precedence over the root copy. */
function frozenPreparationCollections(
  evidence: TechnicalSources,
  snapshot: PreparationOrder["technical_snapshot"],
): TechnicalSources {
  function collection<T extends object>(saved?: T[], legacy?: T[]): T[] {
    const rows = Array.isArray(saved) ? saved : Array.isArray(legacy) ? legacy : [];
    return rows.filter(row => row !== null && typeof row === "object" && !Array.isArray(row));
  }
  return {
    ...evidence,
    version: evidence.version ?? null,
    gamme: evidence.gamme ?? null,
    quality_plan: evidence.quality_plan ?? null,
    documents: collection(evidence.documents, snapshot?.documents),
    purchases: collection(evidence.purchases, snapshot?.achats),
    operations: collection(evidence.operations, snapshot?.operations),
    components: collection(evidence.components, snapshot?.nomenclature),
    characteristics: collection(evidence.characteristics),
  };
}

export type StockCandidate = {
  lot_id: string;
  lot_code: string;
  article_id: string;
  piece_technique_version_id: string | null;
  indice: string | null;
  stock_scope: string;
  lot_status: string;
  qty_available: number;
  warehouse_id: string;
  location_id: string;
  stock_level_id: string;
  stock_batch_id: string | null;
};

export async function preparationAudit(
  tx: Db,
  audit: AuditContext,
  ofId: number,
  action: string,
  details: Record<string, unknown>,
) {
  const log = await repoInsertAuditLog({
    ...audit,
    tx,
    body: {
      event_type: "ACTION",
      action,
      entity_type: "ordres_fabrication",
      entity_id: String(ofId),
      details,
      page_key: audit.page_key,
      path: audit.path,
      client_session_id: audit.client_session_id,
    },
  });
  if (log)
    await enqueueProductionOfChanged(tx, {
      ofId,
      auditId: log.id,
      action: "updated",
      occurredAt: log.created_at,
    });
}

export async function loadPreparationOrder(
  tx: Db,
  id: number,
  lock = false,
): Promise<PreparationOrder> {
  const row = (
    await tx.query<PreparationOrder>(
      `SELECT o.id::bigint::int AS id,o.numero,o.statut::text,o.technical_readiness,o.piece_technique_id::text,o.article_id::text,o.client_id,
    COALESCE(${effectivePreparationVersionSql("o")},
      (SELECT v.id FROM public.piece_technique_versions v WHERE v.piece_technique_id=o.piece_technique_id
       AND v.statut<>'OBSOLETE' ORDER BY v.is_current DESC,v.created_at DESC,v.id LIMIT 1))::text AS version_id,
    o.quantite_lancee::float8,o.updated_at::text,o.technical_snapshot_sha256,o.preparation_rules_version,o.technical_snapshot,o.technical_preparation
    FROM public.ordres_fabrication o WHERE o.id=$1 ${lock ? "FOR UPDATE OF o" : ""}`,
      [id],
    )
  ).rows[0];
  if (!row) throw new HttpError(404, "OF_NOT_FOUND", "OF introuvable.");
  return row;
}

/** Late execution evidence never rewrites the frozen technical product. */
export function assertExecutionEvidenceMutable(of: PreparationOrder, expected: string) {
  if (of.updated_at !== expected)
    throw new HttpError(409, 'CONCURRENT_MODIFICATION', 'Cet OF a changé. Rechargez le dossier avant de sauvegarder.');
  if (!['BROUILLON', 'PLANIFIE', 'EN_COURS', 'EN_PAUSE'].includes(of.statut))
    throw new HttpError(409, 'OF_PREPARATION_LOCKED', 'Cet OF est clôturé ou annulé. Consultez son historique.');
}
export function assertPreparationMutable(
  of: PreparationOrder,
  expected: string,
) {
  if (of.updated_at !== expected)
    throw new HttpError(
      409,
      "CONCURRENT_MODIFICATION",
      "Cet OF a changé. Rechargez le dossier avant de sauvegarder.",
    );
  if (of.statut !== "BROUILLON")
    throw new HttpError(
      409,
      "OF_PREPARATION_LOCKED",
      "La préparation est verrouillée après planification.",
    );
}

export async function loadStockCandidates(
  tx: Db,
  of: PreparationOrder,
): Promise<StockCandidate[]> {
  return (
    await tx.query<StockCandidate>(
      `SELECT a.lot_id::text,l.lot_code,a.article_id::text,l.piece_technique_version_id::text,v.indice,
    CASE WHEN l.origin_stock_scope='OLD' THEN 'OLD' ELSE COALESCE(l.source_scope,l.stock_scope,w.stock_scope,'NEW') END AS stock_scope,
    COALESCE(l.lot_status,'LIBERE') AS lot_status,a.qty_available::float8,a.warehouse_id::text,a.location_id::text,a.stock_level_id::text,a.stock_batch_id::text
    FROM ${RETURN_AWARE_STOCK_SQL} a JOIN public.lots l ON l.id=a.lot_id
    JOIN public.warehouses w ON w.id=a.warehouse_id JOIN public.articles article ON article.id=a.article_id
    LEFT JOIN public.piece_technique_versions v ON v.id=l.piece_technique_version_id
    WHERE article.piece_technique_id=$1::uuid AND a.managed_in_stock AND a.qty_available>0
    ORDER BY l.id,a.stock_level_id,a.stock_batch_id`,
      [of.piece_technique_id],
    )
  ).rows;
}

export async function evaluateOfPreparation(tx: Db, id: number, beforePublication?: InspectionBeforePublication) {
  const of = await loadPreparationOrder(tx, id);
  const profile = (
    await tx.query<{
      decisions: PreparationDecisions;
      version: number;
      approved_source_hash: string | null;
    }>(
      "SELECT decisions,version,approved_source_hash FROM public.piece_version_preparation WHERE piece_technique_version_id=$1::uuid",
      [of.version_id],
    )
  ).rows[0];
  const frozenDecisions =
    of.technical_snapshot?.preparation_decisions ?? profile?.decisions ?? {};
  const decisions = of.technical_snapshot_sha256 && !programmingDecisionDefined(frozenDecisions.programming) && of.technical_preparation?.execution_programming
    ? {...frozenDecisions, programming: of.technical_preparation.execution_programming}
    : frozenDecisions;
  const { rows } = await tx.query<{ sources: TechnicalSources }>(
    `
    WITH v AS (SELECT * FROM public.piece_technique_versions WHERE id=$1::uuid AND piece_technique_id=$2::uuid),
    g AS (SELECT * FROM public.gammes WHERE piece_technique_version_id=$1::uuid AND (id=$5::uuid OR is_current)
      ORDER BY (id=$5::uuid) DESC NULLS LAST,created_at DESC,id LIMIT 1),
    inspection_links AS (
      SELECT l.document_id FROM public.ged_document_links l
      JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL
      WHERE l.entity_type='PIECE_TECHNIQUE_VERSION' AND l.entity_id=$1::text AND l.link_role='FICHE_AUTOCONTROLE'
    ),
    docs AS (SELECT DISTINCT d.id::text,dv.id::text AS version_id,
      CASE WHEN l.entity_type='PIECE_TECHNIQUE' THEN 'FICHE_AUTOCONTROLE' ELSE l.link_role END AS role,
      blob.sha256,dv.original_name,blob.mime_type
      FROM public.ged_document_links l JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL
      JOIN public.ged_document_versions dv ON dv.id=d.current_version_id AND dv.status='APPLICABLE'
      JOIN public.ged_blobs blob ON blob.id=dv.blob_id
      JOIN public.ged_upload_sessions us ON us.id=dv.upload_session_id AND us.scan_status='clean' AND us.quarantine_status='released'
      WHERE (l.entity_type='PIECE_TECHNIQUE_VERSION' AND l.entity_id=$1::text AND l.link_role IS DISTINCT FROM 'PLAN_SOUS_TRAITANCE')
        OR (l.entity_type='PIECE_TECHNIQUE' AND l.entity_id=$2::text
          AND l.link_role='DOSSIER_TECHNIQUE' AND d.class_key='RELEVE_CONTROLE'
          AND lower(concat_ws(' ',d.title,dv.original_name)) ~ '(auto[ _-]?contr[oô]le|(^|[^a-z0-9])md[ _-]?07([^0-9]|$))'
          AND NOT EXISTS (SELECT 1 FROM inspection_links)
          AND (SELECT count(DISTINCT COALESCE(indice_externe_original,indice)) FROM public.piece_technique_versions WHERE piece_technique_id=$2::uuid)=1)),
    qp AS (SELECT q.* FROM public.quality_control_plan q WHERE q.piece_version_id=$1::uuid AND q.status='PUBLISHED'
      AND q.archived_at IS NULL AND (q.effective_from IS NULL OR q.effective_from<=now()) AND (q.effective_to IS NULL OR q.effective_to>now())
      AND q.trigger_type IN ('IN_PROCESS','FINAL','FIRST_ARTICLE') ORDER BY q.published_at DESC,q.id LIMIT 1)
    SELECT jsonb_build_object('version',(SELECT to_jsonb(v)||jsonb_build_object('effective',v.date_effet IS NULL OR v.date_effet<=CURRENT_DATE) FROM v),
      'gamme',(SELECT to_jsonb(g)||jsonb_build_object('is_current',true) FROM g),
      'purchases',COALESCE((SELECT jsonb_agg(
        ${TECHNICAL_PURCHASE_SNAPSHOT_SQL}
        || CASE WHEN op.id IS NOT NULL AND op.id IS DISTINCT FROM p.gamme_operation_id
             THEN jsonb_build_object('gamme_operation_id',op.id,'phase',op.phase,'gamme_id',op.gamme_id)
             ELSE '{}'::jsonb END
        || CASE WHEN p.type_achat IN ('SOUS_TRAITANCE','TRAITEMENT') AND EXISTS(
          SELECT 1 FROM public.article_subcontract_definition d JOIN public.articles a ON a.id=d.article_id
          WHERE d.article_id=p.article_id AND d.piece_technique_version_id IN (${compatibleSubcontractVersionsSql("$1")})
            AND d.piece_technique_id=$2::uuid AND d.material_provider='SUPPLIER' AND a.code LIKE 'ST-%'
        ) THEN jsonb_build_object('supplier_material',true) ELSE '{}'::jsonb END
        || CASE WHEN p.type_achat='CONSOMMABLE' THEN
        jsonb_build_object('article_policy',(SELECT jsonb_build_object('stock_managed',a.stock_managed,'consumption_mode',a.consumption_mode,
          'receipt_quality_required',a.receipt_quality_required,'unit',a.unite,'consumable',
          EXISTS(SELECT 1 FROM public.article_category_link acl WHERE acl.article_id=a.id AND acl.category_code='consommable')) FROM public.articles a WHERE a.id=p.article_id))
        ELSE '{}'::jsonb END ORDER BY p.phase,p.id) FROM public.pieces_techniques_achats p
        LEFT JOIN public.pieces_techniques_operations linked ON linked.id=p.gamme_operation_id
        LEFT JOIN public.pieces_techniques_operations op ON op.gamme_id=(SELECT id FROM g)
          AND COALESCE(op.gamme_source_operation_id,op.id)=COALESCE(linked.gamme_source_operation_id,linked.id)
        WHERE p.piece_technique_id=$2::uuid AND p.piece_technique_version_id=$1::uuid
          AND (p.gamme_operation_id IS NULL OR op.id IS NOT NULL)),'[]'),
      'documents',COALESCE((SELECT jsonb_agg(to_jsonb(docs) ORDER BY docs.id,docs.role) FROM docs),'[]'),
      'operations',COALESCE((SELECT jsonb_agg(
        to_jsonb(op) - ARRAY['amelioration_id','amelioration_continue','machine_ids','programmation_minutes','gamme_source_operation_id']
        || ${operationPackagingSql("op")} || ${operationProgramsSql("op")} || ${operationTimeOriginSql("op")}
        || CASE WHEN op.type_operation='CONTROLE' AND op_workshop.settings ? 'control_options'
             THEN jsonb_build_object('control_options',op_workshop.settings->'control_options') ELSE '{}'::jsonb END
        || jsonb_strip_nulls(jsonb_build_object('machine_ids',op.machine_ids,'programmation_minutes',op.programmation_minutes))
        ORDER BY op.phase,op.id) FROM ${pieceOperationSource("op")} WHERE op_source.gamme_id=(SELECT id FROM g)),'[]'),
      'components',COALESCE((SELECT jsonb_agg(to_jsonb(b)||jsonb_build_object('child_code',COALESCE(cp.code_piece,ca.code),'child_designation',COALESCE(cp.designation,ca.designation)) ORDER BY b.rang,b.id) FROM public.pieces_techniques_nomenclature b LEFT JOIN public.pieces_techniques cp ON cp.id=b.child_piece_technique_id LEFT JOIN public.articles ca ON ca.id=b.child_article_id WHERE ${applicableBomScopeSql('b', '$2::uuid', '$1::uuid')}),'[]'),
      'quality_plan',(SELECT to_jsonb(qp) FROM qp),
      -- Keep the historical empty feedback counter in PostgreSQL's JSONB order.
      -- Live scans are returned separately and never change the signed definition.
      'improvement_returns',0,
      'characteristics',COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.position,c.id) FROM public.quality_control_plan_characteristic c WHERE c.plan_id=(SELECT id FROM qp)),'[]'),
      'missing_documents',(SELECT count(*) FROM public.piece_version_document_requirements r WHERE r.piece_technique_version_id=$1::uuid AND NOT EXISTS(SELECT 1 FROM docs WHERE role=r.document_type_code)),
      'programming_task_valid',EXISTS(SELECT 1 FROM public.piece_version_programming_tasks p JOIN public.users u ON u.id=p.assignee_id AND u.status='Active' WHERE p.id=$3::uuid AND p.piece_technique_version_id=$1::uuid AND (p.of_id IS NULL OR p.of_id=$4::bigint) AND p.estimated_hours>0)
    ) AS sources`,
    [
      of.version_id,
      of.piece_technique_id,
      decisions.programming?.task_id ?? null,
      id,
      of.technical_preparation?.selected_gamme_id ?? null,
    ],
  );
  const improvementReturns = await readImprovementReturns(tx, id);
  const frozenSources = of.technical_snapshot?.preparation_evidence;
  const sourceLink = !frozenSources || frozenSources.shared_blank_from ? await readSharedLink(tx,id) : null;
  const sharedLink = sourceLink?.additional_of_id === id ? sourceLink : null;
  const sourceProof = frozenSources?.shared_blank_from ?? (sharedLink ? blankOrigin(sharedLink) : null);
  const feed = sharedLink && sourceProof?.group_id === sharedLink.group_id ? await readSharedFeed(tx,sharedLink) : null;
  const member = !frozenSources || frozenSources.symmetric_finishing ? await readSymmetricOfMemberTx(tx, id) : null;
  const finishing = member && member.member_role !== "COMMON" ? {
    common_of_id:member.common_of_id, common_number:member.common_number,
  } : frozenSources?.symmetric_finishing;
  const rulesVersion = preparationRulesVersion(of);
  const ticket = of.technical_preparation?.index_rework;
  if(ticket) await verifyRework(tx,id,ticket,of.version_id,of.quantite_lancee);
  const initialEvidence = frozenSources && !frozenSources.quality_plan
    ? {...frozenSources, ...(of.technical_preparation?.execution_quality ?? {
        quality_plan: rows[0].sources.quality_plan,
        characteristics: rows[0].sources.characteristics,
      })}
    : frozenSources ?? projectSupplierManufacturingPreparation(rows[0].sources);
  const evidence = ticket && !frozenSources ? reworkRoute(initialEvidence,ticket) : initialEvidence;
  const {symmetric_finishing: _frozenFinishing, shared_blank_from: _blank, ...sharedSources} = evidence;
  const sharedHash = sourceHash({
    rules: rulesVersion,
    sources: sharedSources,
    // Programme completion does not invalidate a quantity-specific inspection PDF.
    decisions: frozenDecisions,
  });
  // Keep the historical signature input unchanged. The normalized shape is for reading only.
  const sources = frozenSources ? frozenPreparationCollections(evidence, of.technical_snapshot) : evidence;
  // Compare the same OF-specific evidence on both sides of publication.
  // The shared PT hash above intentionally remains independent of the OF pair.
  const dossierSources = sourceProof ? {...sources,shared_blank_from:sourceProof}
    : finishing ? {...sources,symmetric_finishing:finishing} : sources;
  const candidates = await loadStockCandidates(tx, of);
  const stockHashForQuantity = (quantity: number) => sourceHash({
    version: of.version_id,
    quantity,
    candidates,
  });
  const stockHash = stockHashForQuantity(of.quantite_lancee);
  const sheetHash = sourceHash({
    sharedHash,
    of_id: id,
    quantity: of.quantite_lancee,
  });
  const ownStockReview =
    (
      await tx.query<StockReview>(
        "SELECT source_hash,decision,reason FROM public.of_stock_reviews WHERE of_id=$1",
        [id],
      )
    ).rows[0] ?? null;
  const previous = await loadPreviousPreparation(tx, of);
  const previousReview = previous?.stock_review;
  // A review of a previous order never confirms a new order's quantity.
  // Keep the historical rule for already approved dossiers.
  const inheritedStockReview: StockReview | null = rulesVersion < QUANTITY_CONFIRMATION_RULES_VERSION
    && !ownStockReview && previous && previousReview?.decision === "NO_REUSE"
    && (candidates.length === 0 || of.quantite_lancee === previous.quantite_lancee)
    && previousReview.source_hash === stockHashForQuantity(previous.quantite_lancee)
    ? { ...previousReview, source_hash: stockHash, inherited_from_of_id: previousReview.inherited_from_of_id ?? previous.id }
    : null;
  const frozenStockReview = of.technical_snapshot_sha256 ? of.technical_preparation?.inherited_stock_review : null;
  const stockReview = frozenStockReview?.source_hash === ownStockReview?.source_hash && frozenStockReview
    ? frozenStockReview : ownStockReview ?? inheritedStockReview ?? frozenStockReview ?? null;
  let sheet =
    (
      await tx.query<{ id: string; state: string; error_code: string | null }>(
        "SELECT id::text,state,error_code FROM public.of_self_inspection_sheets WHERE of_id=$1 AND source_hash=$2",
        [id, sheetHash],
      )
    ).rows[0] ?? null;
  // A publication may change the approval metadata alone. The approval hash
  // stays exact. Keep the original signed bytes bound to that single transition.
  let publication: InspectionPublication | null = null;
  if (!sheet && sources.quality_plan && of.version_id) {
    const saved = of.technical_preparation?.self_inspection_publication;
    const link = of.technical_snapshot_sha256 && saved?.id === of.technical_preparation?.self_inspection_sheet_id
      ? saved
      : linkPublishedInspection(beforePublication, { of, sources: dossierSources, decisions, rules_version: rulesVersion }, sheetHash);
    if (link && link.published_hash === sheetHash) {
      const match = await tx.query<{ id: string; state: string; error_code: string | null }>(
        `SELECT id::text,state,error_code FROM public.of_self_inspection_sheets
          WHERE of_id=$1 AND id=$2::uuid AND source_hash=$3 AND state='READY'
            AND piece_technique_version_id=$4::uuid AND quality_plan_id=$5::uuid
            AND (snapshot->'of'->>'quantite_lancee')::numeric=$6::numeric`,
        [id, link.id, link.issued_hash, of.version_id, sources.quality_plan.id, of.quantite_lancee],
      );
      if (match.rows[0]) {
        publication = link;
        sheet = match.rows[0];
      }
    }
  }
  const centreRows = (await tx.query<ReworkCentre & { id:string; label:string }>(
    `SELECT id::text, concat_ws(' ',code,designation,type_cf) AS label, code, type_cf,
            machine_family_code, statut, archived_at
       FROM public.centres_frais WHERE id::text=ANY($1::text[])`,
    [sources.operations.map(op => op.cf_id).filter(Boolean)])).rows;
  const centreById = new Map(centreRows.map(row => [row.id, row]));
  // Qualification only. Keep the approved routing and its historical hash unchanged.
  const routingOperations = sources.operations.map(op => ({
    ...op, manual_rework: isManualRework(op, centreById.get(op.cf_id ?? "")),
  }));
  const f: PreparationFacts = {
    version_id: of.version_id,
    version_status: sources.version?.statut ?? null,
    version_current: Boolean(
      sources.version?.is_current && sources.version.effective !== false,
    ),
    manufacturing_mode: sources.version?.manufacturing_mode ?? "SIMPLE",
    symmetric_finishing: finishing && {...finishing, route_current:member?.common_route_current === true},
    shared_blank: sourceProof ? { source:sourceProof.base_number, pieces_per_blank:sourceProof.shared_blank.additional_per_blank,
      valid:feed?.source_current === true && !ticket && !finishing } : undefined,
    decisions,
    purchases: sources.purchases,
    operations: routingOperations,
    client_plan_count: sources.documents.filter((d) =>
      ["PLAN_CLIENT", "PLAN", "TECHNICAL_DRAWING"].includes(d.role),
    ).length,
    manufacturing_plan_count: sources.documents.filter((d) =>
      ["PLAN_FABRICATION", "MANUFACTURING_DRAWING"].includes(d.role),
    ).length,
    required_documents_missing: Number(sources.missing_documents ?? Number.NaN),
    routing_count:
      sources.gamme && ["BROUILLON", "EN_VALIDATION", "APPLICABLE"].includes(sources.gamme.statut) && sources.gamme.is_current
        ? sources.operations.length
        : 0,
    invalid_operations: routingOperations.filter((o) => preparationOperationIssues(o).length > 0).length,
    operation_issues: routingOperations.flatMap((o) => preparationOperationIssues(o).map((issue) => `${o.designation || "Opération"} : ${issue}`)),
    component_count: sources.components.length,
    invalid_components: sources.components.filter(
      (c) =>
        Number(c.quantite) <= 0 ||
        (!c.child_article_id && !c.child_piece_technique_id),
    ).length,
    quality_plan_id: sources.quality_plan?.id ?? null,
    quality_characteristic_count: sources.characteristics.every(
      (c) =>
        c.characteristic_key !== "INIT-01" &&
        Boolean(String(c.label ?? "").trim()) &&
        String(c.label).trim() !== "À compléter",
    )
      ? sources.characteristics.length
      : 0,
    programming_task_valid: rows[0].sources.programming_task_valid,
    programming_reference_valid: sources.operations.some(
      (op) => op.numero_programme === decisions.programming?.reference,
    ),
    index_rework: Boolean(ticket),
    stock_review_current: Boolean(ticket) ||
      (rulesVersion < QUANTITY_CONFIRMATION_RULES_VERSION || of.quantite_lancee > 0) &&
      stockReview?.decision !== "REWORK" &&
      (of.technical_snapshot_sha256
        ? Boolean(stockReview)
        : stockReview?.source_hash === stockHash),
    sheet_current: sheet?.state === "READY" || (rulesVersion >= 2 && Boolean(importedInspection(sources.documents))),
  };
  const items = evaluatePreparation(f, rulesVersion);
  if (ticket || of.technical_preparation?.index_rework_child) {
    const item = items.find(row=>row.key==="stock_compatibility");
    if (item && ticket) item.detail = "Sortie de reprise vérifiée. Aucune matière supplémentaire à débiter.";
    if (item && !ticket) {
      item.status="BLOCKED";
      item.detail="Reprise en cours. Attendez la réception et le contrôle des pièces avant de lancer un complément.";
    }
  }
  if (sources.version?.effective === false) {
    const index = items.find(item => item.key === 'index');
    if (index) { index.status = 'BLOCKED'; index.detail = 'La date d’effet de cet indice est future. Corrigez-la avant de valider.'; }
  }
  const routing = items.find(item => item.key === 'routing');
  if (routing && sources.gamme && sources.gamme.statut !== 'APPLICABLE') {
    const blockers = await readGammePublicationBlockersTx(tx, sources.gamme.id);
    if (blockers.length) { routing.status = 'BLOCKED'; routing.detail = blockers.map(blocker => blocker.message).join(' ; '); }
    else if (routing.status === 'READY') routing.detail = 'Gamme complète : elle deviendra applicable avec la validation du dossier.';
  }
  const importedSheet = importedInspection(sources.documents);
  if (importedSheet && sheet?.state !== "READY") {
    const item = items.find((entry) => entry.key === "self_inspection");
    if (item) item.detail = `Fiche importée depuis la pièce technique : ${importedSheet.original_name ?? "document GED"}. Aucun nouvel import requis.`;
    const quality = items.find((entry) => entry.key === "quality");
    if (quality && !f.quality_plan_id) {
      quality.detail = "La fiche importée est disponible. Les caractéristiques numériques ne sont nécessaires que pour la saisie des mesures dans CERP.";
    }
  }
  const inspectionConflict = !importedSheet && sources.documents.filter(doc => doc.role === "FICHE_AUTOCONTROLE").length > 1;
  if (inspectionConflict) {
    const item = items.find(entry => entry.key === "self_inspection");
    if (item) item.detail = "Plusieurs fiches sont applicables. La Qualité doit identifier le modèle à conserver pour cet indice.";
  }
  if (improvementReturns.length) {
    items.push({ key: "index_review", label: "Fiche d’amélioration continue", status: "MISSING", required: false,
      detail: "Retour de production à consulter pour cette pièce.", scope: "VERSION" });
  }
  const programmingTask =
    (
      await tx.query(
        `SELECT p.id::text,p.assignee_id,p.estimated_hours::float8,p.study_hours::float8,p.status,p.program_reference,p.updated_at::text,concat_ws(' ',u.name,u.surname) AS assignee_name,
          COALESCE((to_jsonb(p)->>'progress_percent')::int,CASE WHEN p.status='DONE' THEN 100 ELSE 0 END) AS progress_percent
    FROM public.piece_version_programming_tasks p JOIN public.users u ON u.id=p.assignee_id WHERE p.piece_technique_version_id=$1::uuid
      AND CASE WHEN $3::boolean THEN p.id=$2::uuid AND (p.of_id IS NULL OR p.of_id=$4::bigint) ELSE p.of_id IS NULL END`,
        [of.version_id, decisions.programming?.task_id ?? null, Boolean(of.technical_snapshot_sha256), id],
      )
    ).rows[0] ?? null;
  const programmers = (
    await tx.query(
      `SELECT u.id,COALESCE(NULLIF(trim(concat_ws(' ',u.name,u.surname)),''),u.username) AS name FROM public.users u WHERE ${PROGRAMMING_ASSIGNEE_PREDICATE_SQL} ORDER BY name,u.id LIMIT 200`,
    )
  ).rows;
  const purchaseSources = (
    await tx.query(
      `SELECT p.piece_technique_version_id::text AS version_id,v.indice,count(*)::int AS count FROM public.pieces_techniques_achats p LEFT JOIN public.piece_technique_versions v ON v.id=p.piece_technique_version_id WHERE p.piece_technique_id=$1::uuid AND p.piece_technique_version_id IS DISTINCT FROM $2::uuid GROUP BY p.piece_technique_version_id,v.indice ORDER BY v.indice NULLS FIRST`,
      [of.piece_technique_id, of.version_id],
    )
  ).rows;
  const stockReuseDecisions = (
    await tx.query(
      `SELECT d.id::text,d.quantity::float8,l.lot_code,d.disposition,d.justification,d.approval_reference,d.created_at::text FROM public.of_stock_reuse_decisions d JOIN public.lots l ON l.id=d.lot_id WHERE d.of_id=$1 ORDER BY d.created_at DESC,d.id`,
      [id],
    )
  ).rows;
  const sharedImpact = (
    await tx.query<{ mutable_of_ids: number[]; frozen_count: number }>(
      `SELECT COALESCE(array_agg(o.id::bigint::int ORDER BY o.id) FILTER(WHERE o.statut='BROUILLON' AND o.technical_snapshot_sha256 IS NULL AND COALESCE(o.technical_readiness,'')<>'VALIDATED'),'{}'::int[]) AS mutable_of_ids,
      count(*) FILTER(WHERE o.technical_snapshot_sha256 IS NOT NULL)::int AS frozen_count
     FROM public.ordres_fabrication o WHERE o.piece_technique_id=$1::uuid AND o.statut NOT IN ('ANNULE','TERMINE','CLOTURE')
     AND COALESCE(${effectivePreparationVersionSql("o")},
       (SELECT v.id FROM public.piece_technique_versions v WHERE v.piece_technique_id=$1::uuid AND v.statut<>'OBSOLETE' ORDER BY v.is_current DESC,v.created_at DESC,v.id LIMIT 1))=$2::uuid`,
      [of.piece_technique_id, of.version_id],
    )
  ).rows[0];
  const consolidation = (
    await tx.query<{ id: string }>(
      `SELECT id::text FROM public.production_consolidations WHERE producer_of_id=$1`,
      [id],
    )
  ).rows[0];
  const centres = new Map(centreRows.map(row => [row.id, row.label]));
  const operationsWithProgramming = sources.operations.filter(op =>
    op.programmation_minutes != null || needsProgramming(op, centres));
  const inheritedProgramming = previous
    && sourceHash(previous.global_programming ?? null) === sourceHash(decisions.programming ?? null)
    ? await inheritOperationProgramming(tx, of, previous, operationsWithProgramming)
    : {};
  const programmingOperations = operationsWithProgramming.map(op => {
    const saved = of.technical_preparation?.operation_programming?.[op.id] ?? inheritedProgramming[op.id];
    const current = programmingPreparationCurrent(op, of.version_id, saved);
    const plannedHours = op.programmation_minutes == null ? null : Number(op.programmation_minutes) / 60;
    const knownProgram = decisions.programming?.mode === "EXISTING"
      && Boolean(op.numero_programme?.trim()) && op.numero_programme === decisions.programming.reference;
    const notRequired = current ? saved?.mode === 'NOT_REQUIRED'
      : plannedHours === 0 || (plannedHours === null && knownProgram);
    const estimatedHours = current ? saved!.estimated_hours : notRequired ? 0 : plannedHours;
    return {operation_id: op.id, designation: op.designation, operation_hash: programmingSourceHash(op),
      estimated_hours: estimatedHours,
      status: notRequired ? 'NOT_REQUIRED' as const : estimatedHours != null ? 'PREPARED' as const : 'TODO' as const,
      inherited_from_of_id: current ? saved?.inherited_from_of_id : undefined};
  });
  const programmingItem = items.find(item => item.key === 'programming');
  if (programmingItem && programmingOperations.length) {
    const prepared = programmingOperations.filter(op => op.status !== 'TODO');
    const hours = prepared.reduce((sum, op) => sum + (op.estimated_hours ?? 0), 0);
    programmingItem.detail = `${prepared.length}/${programmingOperations.length} opérations préparées · ${hours} h prévues. Confirmez le programme CN avant usinage.`;
    // Estimates belong to the OF and do not replace legacy mandatory program evidence.
    if (!programmingItem.required && programmingItem.status !== 'BLOCKED') {
      programmingItem.scope = 'OF';
      programmingItem.status = prepared.length === programmingOperations.length ? 'READY' : 'MISSING';
    }
    if(programmingOperations.every(operation=>operation.status==='NOT_REQUIRED')){
      programmingItem.scope='OF';programmingItem.required=false;programmingItem.status='NOT_REQUIRED';
      programmingItem.detail='Absence de programmation confirmée pour chacune des opérations concernées de cet OF.';
    }
  }
  const sharedReady = isPreparationReady(items.filter(item => item.scope === 'VERSION'));
  const purchasing=sources.purchases.some(p=>['MATIERE','SOUS_TRAITANCE','TRAITEMENT'].includes(p.type_achat));
  if(purchasing){const messages=[...(await readProcurementWarningsTx(tx,id,of.version_id,of.quantite_lancee,sources.purchases)).values()].flat();
    items.push({key:'procurement',label:'Dates prévues et achats fournisseur',scope:'OF',required:false,status:messages.length?'MISSING':'READY',detail:[...new Set(messages)].join(' · ')||'Prévisions et brouillons préparés. Les réceptions réelles restent à confirmer avant fabrication.'});}
  const resourcePreparation=await prepareOperationResources(tx,routingOperations,id, Boolean(of.technical_snapshot_sha256),of.technical_preparation?.manual_postes,of.version_id);
  const resourceIssues=resourcePreparation.filter(operation=>operation.issue);
  const improvementFlags = of.statut === 'BROUILLON' && !of.technical_snapshot_sha256 && sources.gamme
    ? (await tx.query<{id: string; phase: number | null; designation: string; note: string}>(`
      SELECT op.amelioration_id::text AS id,op.phase,op.designation,op.amelioration_continue AS note
      FROM public.pieces_techniques_operations op
      WHERE op.gamme_id=$1 AND op.amelioration_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.gamme_improvement_receipts receipt WHERE receipt.flag_id=op.amelioration_id)
      ORDER BY op.phase,op.id`, [sources.gamme.id])).rows : [];
  items.push({key:'resources',label:'Ressources de fabrication',scope:'OF',required:!of.technical_snapshot_sha256,
    status:resourceIssues.length?'MISSING':'READY',detail:resourceIssues.length?resourceIssues.map(operation=>`${operation.label} : ${operation.issue}`).join(' · '):'Postes habituels et familles de machines disponibles. Le choix des créneaux reste à faire dans le planning.'});
  return {
    precut_candidate: of.statut === "BROUILLON" && !of.technical_snapshot_sha256 && !finishing && !sourceProof && !f.index_rework
      ? precutPreparationCandidate(routingOperations) : null,
    resource_preparation:resourcePreparation,
    gamme_id: sources.gamme?.id ?? null,
    improvement_flags: improvementFlags,
    programming_operations: programmingOperations,
    of: {
      ...of,
      // Existing drafts predate the flag and deliberately follow the
      // compatible revision by default; only an explicit value locks it.
      version_selection_mode: of.technical_preparation?.version_selection_mode === "MANUAL" ? "MANUAL" : "AUTO",
    },
    version: sources.version,
    profile_version: profile?.version ?? 0,
    decisions,
    items,
    warnings: preparationWarnings(items),
    inherited_preparation: { programming: inheritedProgramming, stock_review: inheritedStockReview },
    ready: isPreparationReady(items),
    shared_ready: sharedReady,
    shared_impact: sharedImpact,
    shared_approved:
      sharedReady && profile?.approved_source_hash === sharedHash,
    rules_version: rulesVersion,
    material_decision: materialDecisionMode(f, rulesVersion),
    source_hash: sharedHash,
    stock_hash: stockHash,
    sheet_hash: publication?.issued_hash ?? sheetHash,
    inspection_publication: publication,
    stock_candidates: candidates,
    stock_review: stockReview,
    sheet,
    imported_inspection: importedSheet,
    inspection_conflict: inspectionConflict,
    improvement_returns: improvementReturns,
    sources: dossierSources,
    programming_task: programmingTask,
    programming_assignment_allowed: Boolean(of.technical_snapshot_sha256 && !programmingDecisionDefined(decisions.programming)
      && ['BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE'].includes(of.statut)),
    programmers,
    purchase_sources: purchaseSources,
    stock_reuse_decisions: stockReuseDecisions,
    consolidation_id: consolidation?.id ?? null,
    evaluated_at: new Date().toISOString(),
  };
}

export async function freezeInheritedPreparation(
  tx: Db,
  evaluation: Awaited<ReturnType<typeof evaluateOfPreparation>>,
  actorId: number,
) {
  const { programming, stock_review } = evaluation.inherited_preparation;
  if (!stock_review && !Object.keys(programming).length) return;
  if (stock_review) {
    await tx.query(
      `INSERT INTO public.of_stock_reviews(of_id,source_hash,decision,reason,reviewed_by)
      VALUES($1,$2,'NO_REUSE',$3,$4) ON CONFLICT(of_id) DO NOTHING`,
      [evaluation.of.id, stock_review.source_hash, stock_review.reason, actorId],
    );
  }
  await tx.query(
    `UPDATE public.ordres_fabrication SET technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)
      || jsonb_strip_nulls(jsonb_build_object('inherited_stock_review',$2::jsonb))
      || jsonb_build_object('operation_programming',$3::jsonb||COALESCE(technical_preparation->'operation_programming','{}'::jsonb))
      WHERE id=$1`,
    [evaluation.of.id, JSON.stringify(stock_review), JSON.stringify(programming)],
  );
}

export async function persistPreparationEvaluation(tx: Db, id: number, beforePublication?: InspectionBeforePublication) {
  const evaluation = await evaluateOfPreparation(tx, id, beforePublication);
  await tx.query(
    `INSERT INTO public.of_preparation_evaluations(of_id,piece_technique_version_id,rules_version,source_hash,items,ready)
    VALUES($1,$2::uuid,$3,$4,$5::jsonb,$6) ON CONFLICT(of_id) DO UPDATE SET piece_technique_version_id=excluded.piece_technique_version_id,
    rules_version=excluded.rules_version,source_hash=excluded.source_hash,items=excluded.items,ready=excluded.ready,evaluated_at=now()`,
    [
      id,
      evaluation.of.version_id,
      evaluation.rules_version,
      evaluation.source_hash,
      JSON.stringify(evaluation.items),
      evaluation.ready,
    ],
  );
  return evaluation;
}

export function repoOfImprovementReturns(id: number) {
  return readImprovementReturns(pool, id);
}

export async function repoPreparationWorkbench(id: number) {
  const preparation = await evaluateOfPreparation(pool, id);
  const index_stock = await readIndexStock(pool, preparation.of.piece_technique_id, preparation.of.version_id);
  const warehouses = index_stock.flatMap(v => v.lots.map((lot: { warehouse_id: string }) => lot.warehouse_id));
  const index_destinations = warehouses.length ? await readIndexDestinations(pool, [...new Set<string>(warehouses)]) : [];
  const index_rework = await readReworkSheet(pool,id);
  const previous_material = preparation.of.statut === "BROUILLON" && !preparation.of.technical_snapshot_sha256
    ? await lastCutMaterial(pool, preparation.of) : null;
  // Explain a missing current PDF without silently reusing one issued for
  // a different quantity, technical decision or version.
  const inspection_outdated = !preparation.sheet && !preparation.imported_inspection &&
    (await pool.query("SELECT 1 FROM public.of_self_inspection_sheets WHERE of_id=$1 AND state='READY' LIMIT 1",[id])).rows.length>0;
  const data = { ...preparation, inspection_outdated, previous_material, index_stock, index_destinations, ...(index_rework ? {index_rework} : {}) };
  const history = (await pool.query<{revision_code:string;reason:string;corrected_at:string}>(
    `SELECT r.revision_code,h.reason,h.corrected_at::text FROM public.of_preplan_dossier_revisions h
       JOIN public.of_revisions r ON r.id=h.revision_id WHERE h.of_id=$1 ORDER BY r.revision_rank DESC`, [id],
  )).rows;
  if (!data.of.technical_snapshot_sha256 || data.of.statut !== 'BROUILLON') return {...data,correction_history:history};
  const row = (await pool.query<{blocker: string | null}>(
    'SELECT public.of_preplan_correction_blocker($1) AS blocker', [id],
  )).rows[0];
  return { ...data, correction_history:history, preplan_correction: { blocker: row.blocker } };
}

export async function repoSavePreparationDecisions(
  id: number,
  input: {
    expected_updated_at: string;
    version_id: string;
    expected_version: number;
    decisions: PreparationDecisions;
  },
  audit: AuditContext,
) {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    if (of.technical_snapshot_sha256)
      throw new HttpError(
        409,
        "TECHNICAL_SNAPSHOT_FROZEN",
        "Créez une révision pour modifier une définition déjà figée.",
      );
    if (of.version_id !== input.version_id)
      throw new HttpError(
        409,
        "OF_VERSION_CONFLICT",
        "L’indice sélectionné a changé.",
      );
    await tx.query(
      "SELECT id FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE",
      [input.version_id],
    );
    const current = (
      await tx.query<{ version: number; decisions: PreparationDecisions }>(
        "SELECT version,decisions FROM public.piece_version_preparation WHERE piece_technique_version_id=$1::uuid FOR UPDATE",
        [input.version_id],
      )
    ).rows[0];
    if ((current?.version ?? 0) !== input.expected_version)
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "La préparation de cette pièce a changé. Rechargez les données.",
      );
    await tx.query(
      `INSERT INTO public.piece_version_preparation(piece_technique_version_id,decisions,updated_by)
      VALUES($1::uuid,$2::jsonb,$3) ON CONFLICT(piece_technique_version_id) DO UPDATE SET decisions=excluded.decisions,version=piece_version_preparation.version+1,
      approved_source_hash=NULL,approved_at=NULL,approved_by=NULL,updated_at=now(),updated_by=excluded.updated_by`,
      [
        input.version_id,
        JSON.stringify({ ...current?.decisions, ...input.decisions }),
        audit.user_id,
      ],
    );
    const affected = await invalidateCompatibleDrafts(
      tx,
      of.piece_technique_id,
      input.version_id,
      audit,
    );
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.decisions.save",
      { version_id: input.version_id, affected_of_ids: affected },
    );
    return {
      ...(await persistPreparationEvaluation(tx, id)),
      affected_of_ids: affected,
    };
  });
}

export async function invalidateCompatibleDrafts(
  tx: Db,
  pieceId: string,
  versionId: string,
  audit: AuditContext,
) {
  const rows = (
    await tx.query<{ id: number }>(
      `UPDATE public.ordres_fabrication SET technical_readiness='INCOMPLETE',technical_submitted_at=NULL,technical_submitted_by=NULL,
    updated_at=now(),updated_by=$3 WHERE piece_technique_id=$1::uuid AND statut='BROUILLON' AND technical_snapshot_sha256 IS NULL AND COALESCE(technical_readiness,'')<>'VALIDATED'
    AND ${effectivePreparationVersionSql("ordres_fabrication")}=$2::uuid
    RETURNING id::bigint::int AS id`,
      [pieceId, versionId, audit.user_id],
    )
  ).rows;
  await tx.query(
    "DELETE FROM public.of_preparation_evaluations WHERE of_id=ANY($1::bigint[])",
    [rows.map((r) => r.id)],
  );
  return rows.map((r) => r.id);
}

export async function repoSelectPreparationVersion(
  id: number,
  input: { expected_updated_at: string; version_id: string; version_selection_mode?: "AUTO" | "MANUAL" },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    if(of.technical_preparation?.index_rework || of.technical_preparation?.index_rework_child)
      throw new HttpError(409,"INDEX_REWORK_LOCKED","L’indice est lié à une reprise en cours.");
    if(of.technical_preparation?.version_selection_mode==='MANUAL' && of.version_id && input.version_id!==of.version_id)
      throw new HttpError(409,'OF_DOSSIER_PINNED','L’indice et la révision de cet OF sont conservés. Complétez ce dossier ; un nouveau plan client suit son propre dossier.');
    if (of.technical_snapshot_sha256)
      throw new HttpError(
        409,
        "TECHNICAL_SNAPSHOT_FROZEN",
        "La définition de cet OF est figée.",
      );
    const version = (
      await tx.query(
        "SELECT id FROM public.piece_technique_versions WHERE id=$1::uuid AND piece_technique_id=$2::uuid AND statut<>'OBSOLETE' FOR SHARE",
        [input.version_id, of.piece_technique_id],
      )
    ).rows[0];
    if (!version)
      throw new HttpError(
        422,
        "OF_VERSION_CONFLICT",
        "Cette révision ne correspond pas à la pièce de l’OF.",
      );
    await tx.query(
      // The physical snapshot identity is populated atomically during validation.
      // A draft selection must not partially attach that immutable snapshot.
      `UPDATE public.ordres_fabrication SET
      technical_preparation=technical_preparation||jsonb_build_object('selected_version_id',$2::text,'version_selection_mode','MANUAL'),
      preparation_rules_version=$3,technical_readiness='INCOMPLETE',updated_at=now(),updated_by=$4 WHERE id=$1`,
      [id, input.version_id, PREPARATION_RULES_VERSION, audit.user_id],
    );
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.version.select",
      { version_id: input.version_id },
    );
    return persistPreparationEvaluation(tx, id);
  });
}

export async function repoReviewPreparationStock(
  id: number,
  input: { expected_updated_at: string; source_hash: string; reason: string },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    const evaluation = await evaluateOfPreparation(tx, id);
    if (evaluation.rules_version >= QUANTITY_CONFIRMATION_RULES_VERSION && !(of.quantite_lancee > 0))
      throw new HttpError(409, "OF_QUANTITY_REQUIRED", "Indiquez une quantité à fabriquer supérieure à zéro.");
    if (evaluation.stock_hash !== input.source_hash)
      throw new HttpError(
        409,
        "STOCK_CHANGED",
        "Les disponibilités ont changé. Examinez les lots actualisés.",
      );
    await tx.query(
      `INSERT INTO public.of_stock_reviews(of_id,source_hash,decision,reason,reviewed_by) VALUES($1,$2,'NO_REUSE',$3,$4)
      ON CONFLICT(of_id) DO UPDATE SET source_hash=excluded.source_hash,decision=excluded.decision,reason=excluded.reason,reviewed_at=now(),reviewed_by=excluded.reviewed_by`,
      [id, input.source_hash, input.reason, audit.user_id],
    );
    await tx.query(
      "UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2 WHERE id=$1",
      [id, audit.user_id],
    );
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.stock.review",
      {
        decision: "NO_REUSE",
        quantite_lancee: of.quantite_lancee,
        reason: input.reason,
        source_hash: input.source_hash,
      },
    );
    return persistPreparationEvaluation(tx, id);
  });
}
