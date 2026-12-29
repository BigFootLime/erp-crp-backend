import { inspectedGoodQuantity } from "../domain/treatment-distribution";
import type { PoolClient } from "pg";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { HttpError } from "../../../utils/httpError";
import { qualityRequestHash } from "../../qualite/domain/quality-policy";
import { applyMaterialLotDecision } from "../../qualite/repository/quality-material-lot-decision";
import { insertQualityEvent, resolveReceiptCheckPlan, type QualityActor } from "../../qualite/repository/quality-360.repository";
import { readSubcontractReturnSources } from "../../subcontract/subcontract-return-proof.repository";
import { convertedStockQuantity } from "../domain/receipt-unit-conversion";
import { assertReceiptReleaseAvailable } from "./receipt-quality-release.repository";
import { assertReceiptDocumentIntegrity } from "./receipt-delivery-note.repository";
import { assertTreatmentReturnPlanEvidence } from "../domain/treatment-return-plan";
import { assertSubcontractReceiptDocuments, assertTreatmentReceiptDocuments } from "./receipt-subcontract-documents";

type Queryable = Pick<PoolClient, "query">;
type Sources = Awaited<ReturnType<typeof readSubcontractReturnSources>>;

export async function readSubcontractOperatorReleaseContext(tx: Queryable, lineId: string, sources: Sources, measurementsOnly = false) {
  const deny = (code: string, message: string, details?: Record<string, unknown>): never => { throw new HttpError(409, code, message, details); };
  const first = sources[0];
  if (!first || sources.some(source => source.ofId !== first.ofId || source.operationId !== first.operationId))
    return deny("SUBCONTRACT_RETURN_SCOPE_AMBIGUOUS", "Identifiez un seul OF et une seule opération de traitement par ligne de réception.");
  const scope = (await tx.query<{
    lot_id: string; article_id: string; article_piece_id: string | null; article_family_id: string | null;
    of_piece_id: string; of_family_id: string | null; piece_version_id: string | null;
    supplier_id: string; phase: string; quantity: number; unit: string; receipt_unit: string; coefficient: number;
    reception_id: string; document_codes: string[]; requirements: Array<{type?:string; valeur?:string}>; generated: string[] | null; crp_subcontract: boolean; is_treatment: boolean;
  }>(
    "SELECT lot.id::text AS lot_id,a.id::text AS article_id,a.piece_technique_id::text AS article_piece_id, " +
    "ap.famille_id::text AS article_family_id,o.piece_technique_id::text AS of_piece_id,pt.famille_id::text AS of_family_id, " +
    "o.piece_technique_version_id::text AS piece_version_id,r.fournisseur_id::text AS supplier_id, " +
    "op.phase::text,l.qty_received::float8 AS quantity,l.stock_unit AS unit,l.unite AS receipt_unit,l.stock_conversion_coef::float8 AS coefficient, " +
    "r.id::text AS reception_id,cl.exigences_qualite AS requirements, " +
    "(SELECT s.preparation_snapshot#>'{treatment,requirements}' FROM public.subcontract_purchase_origins s WHERE s.line_id=cl.id) AS generated, " +
    "EXISTS(SELECT 1 FROM public.articles_traitement tr WHERE tr.article_id=a.id) AS is_treatment, " +
    "EXISTS(SELECT 1 FROM public.subcontract_purchase_origins origin WHERE origin.line_id=cl.id " +
    "AND origin.preparation_snapshot->>'materialProvider'='CRP' AND origin.preparation_snapshot ? 'plan') AS crp_subcontract," +
    "ARRAY(SELECT DISTINCT upper(trim(doc.code)) FROM (" +
    " SELECT unnest(cl.documents_attendus) AS code UNION ALL " +
    " SELECT d.document_type_code FROM public.piece_version_document_requirements d WHERE d.piece_technique_version_id=o.piece_technique_version_id UNION ALL " +
    " SELECT d.document_type_code FROM public.client_document_requirements d WHERE d.client_id=o.client_id UNION ALL " +
    " SELECT 'CERTIFICAT_TRAITEMENT' WHERE EXISTS(SELECT 1 FROM public.articles_traitement tr JOIN public.surface_finish_revisions fr " +
    " ON fr.id=tr.finish_revision_id WHERE tr.article_id=a.id AND fr.certificat_requis)) doc " +
    " WHERE upper(trim(doc.code)) NOT IN ('','PLAN','BL','BON_LIVRAISON','FICHE_AUTOCONTROLE') ORDER BY 1) AS document_codes " +
    "FROM public.reception_fournisseur_lignes l JOIN public.receptions_fournisseurs r ON r.id=l.reception_id " +
    "JOIN public.commande_fournisseur_ligne cl ON cl.id=l.commande_fournisseur_ligne_id " +
    "JOIN public.ordres_fabrication o ON o.id=cl.of_id AND o.id=$2 " +
    "JOIN public.of_operations op ON op.id=$3::uuid AND op.of_id=o.id " +
    "JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id JOIN public.articles a ON a.id=l.article_id " +
    "LEFT JOIN public.pieces_techniques ap ON ap.id=a.piece_technique_id JOIN public.lots lot ON lot.id=l.lot_id AND lot.article_id=a.id " +
    "WHERE l.id=$1::uuid AND r.status IN ('OPEN','CLOSED') AND r.origin_type='SUPPLIER' AND r.confirmation_state IS DISTINCT FROM 'DRAFT' " +
    "AND lot.lot_status='QUARANTAINE' AND (lot.expiry_at IS NULL OR lot.expiry_at>now()) " +
    "AND l.processing_policy='PIECES_CONTROLE_EMBALLAGE' AND l.receipt_tool_id IS NULL AND l.stock_managed " +
    "AND l.receipt_quality_required AND NOT l.processing_reconciliation_required AND upper(trim(l.stock_unit))=upper(trim(a.unite)) AND l.stock_conversion_coef>0 " +
    "AND cl.type='SOUS_TRAITANCE' AND cl.statut_ligne='ACTIVE' " +
    "AND NOT EXISTS(SELECT 1 FROM public.quality_control q WHERE (q.lot_id=lot.id OR q.reception_ligne_id=l.id " +
    "OR (q.source_type='LOT' AND q.source_id=lot.id::text)) AND q.status::text<>'CANCELLED') " +
    "AND NOT EXISTS(SELECT 1 FROM public.reception_incoming_inspections i WHERE i.reception_line_id=l.id) " +
    "AND NOT EXISTS(SELECT 1 FROM public.non_conformity nc WHERE nc.lot_id=lot.id OR (nc.reception_ligne_id=l.id AND NOT EXISTS (" +
    " SELECT 1 FROM public.reception_processing_events e JOIN public.stock_movements m ON m.id=(e.details->>'movementId')::uuid " +
    " WHERE e.receipt_line_id=l.id AND e.event_type='SUBCONTRACT_QUARANTINE_STOCK' AND m.status='POSTED' " +
    " AND e.details->>'lotId'=nc.lot_id::text AND e.details->>'nonConformityId'=nc.id::text))) " +
    "AND NOT EXISTS(SELECT 1 FROM public.reception_packaging p WHERE p.receipt_line_id=l.id AND p.voided_at IS NULL) " +
    "AND NOT EXISTS(SELECT 1 FROM public.reception_fournisseur_stock_receipts s WHERE s.reception_line_id=l.id) " +
    "AND NOT EXISTS(SELECT 1 FROM public.stock_batches b WHERE b.lot_id=lot.id AND b.qty_total>0) " +
    "AND NOT EXISTS(SELECT 1 FROM public.stock_movement_lines ml JOIN public.stock_movements m ON m.id=ml.movement_id " +
    "WHERE ml.lot_id=lot.id AND m.status='POSTED')",
    [lineId, first.ofId, first.operationId],
  )).rows[0];
  if (!scope) return deny("SUBCONTRACT_RETURN_RECONCILIATION_REQUIRED",
    "Vérifiez le lot isolé, son état et les opérations déjà enregistrées sur cette réception avant de valider le retour.");
  if (sources.some(source => source.unit.trim().toUpperCase() !== scope.receipt_unit.trim().toUpperCase()) ||
    Math.abs(sources.reduce((sum, source) => sum + source.quantity, 0) - scope.quantity) > 1e-9)
    return deny("SUBCONTRACT_RETURN_PROOF_INCOMPLETE", "Rattachez toutes les pièces reçues aux lots expédiés et à leurs autocontrôles.");
  const generated = scope.generated;
  const operatorChecks = scope.is_treatment && Array.isArray(generated) && scope.requirements?.every(item =>
    item.type === "SPECIFICATION" && item.valeur && (generated.includes(item.valeur) || item.valeur.startsWith("Complément · ")));
  if (!measurementsOnly && scope.requirements?.length && !operatorChecks)
    return deny("SUBCONTRACT_RETURN_PURCHASE_REQUIREMENTS_REQUIRED",
      "Complétez les contrôles spécifiques de la commande de traitement avant de valider le retour.",
      { requirements: scope.requirements.map(requirement => requirement.type ?? "Exigence fournisseur") });

  if (!measurementsOnly && operatorChecks && sources.some(item => item.recorded && inspectedGoodQuantity(item) > 0 && !item.recorded.requirementsConfirmed)
      && scope.requirements.length)
    return deny("SUBCONTRACT_TREATMENT_CHECKS_REQUIRED", "Confirmez les contrôles du traitement et de la consigne de la pièce.");
  const modelDocuments = !measurementsOnly && scope.crp_subcontract
    ? await assertSubcontractReceiptDocuments(tx, scope.reception_id, lineId, false) : [];
  if (!measurementsOnly && scope.is_treatment) {
    modelDocuments.push(...await assertTreatmentReceiptDocuments(tx, scope.reception_id, lineId));
  }
  const documentCodes = measurementsOnly ? [] : scope.document_codes.filter(code => !modelDocuments.some(doc => doc.kind === code));
  const documents = documentCodes.length ? (await tx.query<{
    id: string; code: string; tag: string | null; storage_path: string; size_bytes: string; sha256: string | null;
  }>(`SELECT id::text,upper(trim(document_type)) AS code,upper(trim(label)) AS tag,storage_path,size_bytes::text,sha256
    FROM public.reception_fournisseur_documents WHERE reception_id=$1::uuid AND removed_at IS NULL
      AND (reception_line_id=$2::uuid OR (reception_line_id IS NULL AND (SELECT count(*) FROM public.reception_fournisseur_lignes WHERE reception_id=$1)=1))
    ORDER BY created_at DESC,id FOR SHARE`, [scope.reception_id,lineId])).rows : [];
  const missingDocuments = documentCodes.filter(code => !documents.some(doc => doc.code === code || doc.tag === code));
  if (missingDocuments.length)
    return deny("SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      `Joignez dans Réceptions les documents requis au lot traité : ${missingDocuments.join(", ")}.`, { documentCodes: missingDocuments });
  for (const code of documentCodes) {
    await assertReceiptDocumentIntegrity(documents.find(doc => doc.code === code || doc.tag === code)!,
      code, "SUBCONTRACT_RETURN_DOCUMENT");
  }

  const anchor = { article_id: scope.article_id, fournisseur_id: scope.supplier_id, operation_code: scope.phase };
  const plans = new Map<string, NonNullable<Awaited<ReturnType<typeof resolveReceiptCheckPlan>>>>();
  const contexts: Array<{piece_technique_id?:string;piece_version_id?:string;famille_id?:string}> = [{ piece_technique_id: scope.of_piece_id, piece_version_id: scope.piece_version_id ?? undefined,
    famille_id: scope.of_family_id ?? undefined }];
  if (scope.article_piece_id !== scope.of_piece_id)
    contexts.push({piece_technique_id:scope.article_piece_id ?? undefined,piece_version_id:undefined,famille_id:scope.article_family_id ?? undefined});
  for (const context of contexts) {
    const plan = await resolveReceiptCheckPlan(tx,{...anchor,...context});
    if (!plan || plans.has(plan.plan.id)) continue;
    if (!measurementsOnly) assertTreatmentReturnPlanEvidence({code:plan.plan.code,characteristics:plan.characteristics}, sources.filter(item => !item.recorded || inspectedGoodQuantity(item) > 0));
    plans.set(plan.plan.id,plan);
  }
  return { ...scope, ofId: first.ofId, operationId: first.operationId,
    plans:[...plans.values()].map(item=>({id:item.plan.id,code:item.plan.code,version:item.plan.version,characteristics:item.characteristics})),
    documentIds:[...new Set([...modelDocuments,...documents].map(doc => doc.id))] };
}

export async function releaseVerifiedSubcontractReturn(tx: PoolClient, input: {
  lineId: string; idempotencyKey: string; scope: Pick<NonNullable<Awaited<ReturnType<typeof readSubcontractOperatorReleaseContext>>>,
    "lot_id" | "ofId" | "operationId" | "quantity" | "unit" | "coefficient" | "plans" | "documentIds" | "of_piece_id" | "article_id" | "supplier_id">;
  sources: Sources; actor: QualityActor;
  supplierMaterial?: { documents: Awaited<ReturnType<typeof assertSubcontractReceiptDocuments>>;
    measurements: Array<{characteristicKey:string;label:string;sampleNo:number;value:number}> };
}) {
  const { scope, lineId, sources, actor } = input;
  if ((!sources.length && !input.supplierMaterial) || sources.some(source => !source.recorded)) return null;
  const population = convertedStockQuantity(scope.quantity, scope.coefficient);
  const good = input.supplierMaterial ? scope.quantity : sources.reduce((sum, item) => sum + inspectedGoodQuantity(item), 0);
  if (!(good > 0) || good > scope.quantity) return null;
  const qty = convertedStockQuantity(good, scope.coefficient);
  const held = population - qty;
  const partial = held > 1e-9;
  const decision = partial ? "PARTIAL" : "FULL";
  const verdict = partial ? "PARTIEL" : "CONFORME";
  await assertReceiptReleaseAvailable(tx, { id: lineId, unit: scope.unit, quantity: population }, qty, scope.unit);
  const evidence = { lineId, lotId: scope.lot_id, ofId: scope.ofId, operationId: scope.operationId, quantity: qty, held, population, unit: scope.unit,
    plans:scope.plans.map(({id,code,version})=>({id,code,version})), documentIds:scope.documentIds,
    sources: sources.map(source => ({ issueId: source.issueId, quantity: source.quantity, quantityGood: inspectedGoodQuantity(source), proofStatus: source.proofStatus, proofIds: source.proofs.map(proof => proof.controlId ?? proof.documentId) })),
    ...(input.supplierMaterial ? { materialProvider: "SUPPLIER", ...input.supplierMaterial } : {}) };
  const proofSha256 = qualityRequestHash("receptions.subcontract-return-release", evidence);
  const reference = await generateTransactionalBusinessCode(tx, { prefix: "CQ" });
  const { id: controlId, correlation_id: correlationId } = (await tx.query<{ id: string; correlation_id: string }>(
    "INSERT INTO public.quality_control(reference,control_type,status,result,controlled_by,validated_by,validation_date, " +
    "source_type,source_id,trigger_type,of_id,operation_id,piece_technique_id,lot_id,article_id,fournisseur_id,reception_ligne_id,unite, " +
    "qty_population,qty_controlled,qty_conforming,qty_released,qty_held,verdict,verdict_computed,comments,created_by,updated_by) " +
    "VALUES($1,'RECEPTION','VALIDATED',$12,$2,$2,now(),'LOT',$6::uuid::text,'RECEPTION',$3,$4,$5,$6,$7,$8,$9,$10," +
    "$11,$11,$13,$13,$14,$15,$15,'Contrôle opérateur du retour de traitement.',$2,$2) RETURNING id::text,correlation_id::text",
    [reference, actor.user_id, scope.ofId, scope.operationId, scope.of_piece_id, scope.lot_id, scope.article_id, scope.supplier_id, lineId, scope.unit, population, partial ? "PARTIAL" : "OK", qty, held, verdict],
  )).rows[0];
  await tx.query(
    "INSERT INTO public.quality_control_points(quality_control_id,characteristic,characteristic_key,sample_no,value_boolean,result,measured_at,recorded_by) " +
    "VALUES($1::uuid,$3,'RETOUR-TRAITEMENT-ASPECT',1,true,'OK',now(),$2)",
    [controlId, actor.user_id, partial ? "Aspect des pièces bonnes après tri du retour" : "Aspect du retour de traitement"],
  );
  for (const point of input.supplierMaterial?.measurements ?? []) {
    await tx.query(`INSERT INTO public.quality_control_points(quality_control_id,characteristic,characteristic_key,
      sample_no,measured_value,unit,result,measured_at,recorded_by)
      VALUES($1::uuid,$2,$3,$4,$5,'mm','OK',now(),$6)`,
    [controlId,point.label,point.characteristicKey,point.sampleNo,point.value,actor.user_id]);
  }
  const { id: decisionId } = (await tx.query<{ id: string }>(
    "INSERT INTO public.quality_release_decision(quality_control_id,decision,object_type,object_id,qty,unite,verdict," +
    "decided_by,executed_by,preview_sha256,idempotency_key,correlation_id) " +
    "VALUES($1::uuid,$9,'LOT',$2::uuid,$3,$4,$10,$5,$5,$6,$7,$8::uuid) RETURNING id::text",
    [controlId, scope.lot_id, qty, scope.unit, actor.user_id, proofSha256, input.idempotencyKey, correlationId, decision, verdict],
  )).rows[0];
  await applyMaterialLotDecision(tx, {
    execution: { id: controlId, lot_id: scope.lot_id, source_type: "LOT", source_id: scope.lot_id, trigger_type: "RECEPTION", correlation_id: correlationId },
    decision, released: qty, unit: scope.unit, actorId: actor.user_id, decisionId,
  });
  await insertQualityEvent(tx, { entity_type: "CONTROL", entity_id: controlId, event_type: "SUBCONTRACT_OPERATOR_RETURN_RELEASED",
    actor, old_values: null, new_values: { ...evidence, decisionId, proofSha256 }, idempotency_key: input.idempotencyKey,
    correlation_id: correlationId, rule_code: "SUBCONTRACT_RETURN_OPERATOR" });
  return { controlId, decisionId, releasedQuantity: qty };
}
