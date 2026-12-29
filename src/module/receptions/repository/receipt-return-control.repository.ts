import { assertSettlementRequest, settleSubcontractTx } from "./subcontract-settlement.repository";
import { readReturnLabels } from "./receipt-return-labels.repository";
import { readReturnExits, remainingIsolation } from "./receipt-return-exits.repository";
import { treatmentBags } from "./receipt-treatment-packaging.repository";
import { inspectedGoodQuantity, treatmentDistribution } from "../domain/treatment-distribution";
import { pinnedCrpSubcontractSql } from "../../subcontract/subcontract-issue-scope";
import { assertSubcontractReceiptDocuments, assertTreatmentReceiptDocuments } from "./receipt-subcontract-documents";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { consumableCommand } from "../../production/repository/consumable-command.repository";
import { readVerifiedAutocontrolScan, type AutocontrolScanFile } from "../../qualite/repository/autocontrol-scan";
import type { AutocontrolProof } from "../../qualite/domain/autocontrol-proof";
import { insertQualityEvent, lockReceiptPlanQualification, type QualityActor } from "../../qualite/repository/quality-360.repository";
import { repoCreateNonConformityTx } from "../../qualite/repository/qualite.repository";
import { readPinnedWorkshopPaperScan, type PaperDepartureProof } from "../../subcontract/subcontract-paper-proof.repository";
import { readSubcontractReturnSources, returnProofBlock, SUBCONTRACT_RETURN_VERIFIED } from "../../subcontract/subcontract-return-proof.repository";
import type { SubcontractReturnControlBody } from "../validators/receipt-processing.validators";
import { processingEvent, readProcessingLine } from "./receipt-processing.repository";
import { readSubcontractOperatorReleaseContext, releaseVerifiedSubcontractReturn } from "./receipt-subcontract-operator-release.repository";
import { closeTreatmentReception, quarantineSubcontractReturn, routeConformingSubcontractReturn } from "./receipt-subcontract-destination.repository";
import { SUBCONTRACT_FINISHED_STOCK, SUBCONTRACT_QUARANTINE_STOCK, SUBCONTRACT_WIP_RELEASED } from "./receipt-subcontract-stock-evidence";
import { treatmentReceiptLineSql } from "./treatment-receipt-access";
import { readSupplierSubcontractControl } from "./receipt-subcontract-supplier.repository";
import { validateStandalonePlanMeasurements } from "../domain/treatment-return-plan";

const commandType = "RECEIPT_SUBCONTRACT_RETURN_CONTROL";
type Queryable = Pick<PoolClient, "query">;

async function readReturnLine(tx: Queryable, receptionId: string, lineId: string, lock = false) {
  const line = (await tx.query<{ lotId: string | null; supplierId: string; status: string; version: number; instructions: string[] }>(
    "SELECT l.lot_id::text AS \"lotId\",r.fournisseur_id::text AS \"supplierId\",r.status,l.processing_version::int AS version, " +
    "ARRAY(SELECT e->>'valeur' FROM public.commande_fournisseur_ligne cl JOIN public.subcontract_purchase_origins s ON s.line_id=cl.id " +
    "CROSS JOIN LATERAL jsonb_array_elements(cl.exigences_qualite) e WHERE cl.id=l.commande_fournisseur_ligne_id " +
    "AND s.preparation_snapshot ? 'treatment' AND e->>'type'='SPECIFICATION' AND nullif(e->>'valeur','') IS NOT NULL) AS instructions " +
    "FROM public.reception_fournisseur_lignes l JOIN public.receptions_fournisseurs r ON r.id=l.reception_id " +
    "WHERE r.id=$1::uuid AND l.id=$2::uuid" + (lock ? " FOR NO KEY UPDATE OF l,r" : ""),
    [receptionId, lineId],
  )).rows[0];
  if (!line) throw new HttpError(404, "RECEIPT_LINE_NOT_FOUND", "Ligne de réception introuvable.");
  return line;
}

export async function readReceiptReturnControl(receptionId: string, lineId: string, mayReceive: boolean, treatmentsOnly = false, maySettle = false) {
  const line = await readReturnLine(pool, receptionId, lineId);
  const supplierControl = await readSupplierSubcontractControl(receptionId,lineId,mayReceive);
  const scope = { receptionId, lineId };
  if (supplierControl) return { ...supplierControl, ...await readReturnLabels(pool,scope,[],mayReceive) };
  const details = await readSubcontractReturnSources(pool, lineId);
  if (treatmentsOnly && !details.length && !(await pool.query(`SELECT 1 FROM public.reception_fournisseur_lignes l
    WHERE l.id=$1::uuid AND ${treatmentReceiptLineSql("l")}`, [lineId])).rowCount)
    throw new HttpError(404, "RECEIPT_LINE_NOT_FOUND", "Retour de traitement introuvable.");
  const stockEvents = (await pool.query<{ details: {
    originId?: string; originIds?: string[]; sourceIssueId?: string; destination: "FINISHED_STOCK" | "QUARANTINE" | "NEXT_OPERATION";
    lotId?: string; movementId?: string; sourceLotId?: string;
    productionReceiptId?: string; quarantineLocationCode?: string; quarantineLocationId?: string;
  } }>(`SELECT details FROM public.reception_processing_events WHERE receipt_line_id=$1::uuid
      AND event_type IN ($2,$3,$4) ORDER BY created_at DESC,id`, [lineId, SUBCONTRACT_FINISHED_STOCK, SUBCONTRACT_QUARANTINE_STOCK, SUBCONTRACT_WIP_RELEASED])).rows;
  const exits = stockEvents.some(event=>event.details.destination==="QUARANTINE") ? await readReturnExits(pool,lineId) : [];
  const plans = await readReturnLabels(pool,scope,exits,mayReceive);
  const residual = details.length===1 && !details[0].recorded
    ? (await pool.query<{remaining:number}>(`SELECT (p.qty_planned-coalesce(sum(l.qty) FILTER(WHERE l.event_type='RETURN'),0))::int AS remaining
        FROM public.reception_subcontract_origins o JOIN public.subcontract_work_packages p ON p.id=o.package_id
        JOIN public.subcontract_work_package_ledger l ON l.package_id=p.id
        WHERE o.id=$1 AND p.status='SENT' GROUP BY p.id HAVING sum(l.qty) FILTER(WHERE l.event_type='ISSUE')=p.qty_planned`,
        [details[0].originId])).rows[0] : undefined;
  const sources = details.map(source => {
    const good = inspectedGoodQuantity(source);
    const isolated = source.quantity - good;
    const quarantine = stockEvents.find(({details:event}) => event.destination==="QUARANTINE" &&
      event.originId===source.originId && event.sourceIssueId===source.issueId && event.sourceLotId===line.lotId)?.details;
    const original = stockEvents.find(({details:event}) => event.destination!=="QUARANTINE" &&
      event.originIds?.includes(source.originId))?.details;
    const {remaining,next} = remainingIsolation(exits,source.originId,source.issueId,quarantine?.lotId,isolated);
    const nextOperationQuantity = (original?.destination==="NEXT_OPERATION" ? good : 0) + next;
    const quarantineLabels = quarantine && remaining===isolated
      ? plans.labelPlans.find(plan => plan.qualityStatus==="QUARANTAINE" &&
          plan.lotId===quarantine.lotId && plan.movementId===quarantine.movementId) : undefined;
    return {
      ofNumber: source.ofNumber, phase: source.phase,
      ...(residual ? {remainingWithSupplier:residual.remaining,canSettle:maySettle && mayReceive} : {}),
      issueSequence: source.issueSequence, issueQuantity: source.issueQuantity, transferred: source.transferred,
      issueId: source.issueId, proofStatus: source.proofStatus, quantity: source.quantity, unit: source.unit, lotCode: source.lotCode,
      proofs: source.proofs.map(proof => ({
        controlId: proof.controlId, operationId: proof.operationId, mode: proof.mode,
        confirmedAt: proof.confirmedAt, documentId: proof.documentId, measurements: proof.measurements,
      })),
      ...(source.recorded ? { recorded: {
        verdict: source.recorded.verdict, appearance: source.recorded.appearance, nonConformityId: source.recorded.nonConformityId,
        quantityGood:good, quantityIsolated:isolated, disposition:source.recorded.disposition, comment:source.recorded.comment,
        ...(source.recorded.planMeasurements?.length ? { planMeasurements: source.recorded.planMeasurements } : {}),
        // Stock distributions are scoped to a movement, never duplicated on its sources.
        ...(original ? {destination:original.destination, productionReceiptId:original.productionReceiptId} : {}),
        ...(nextOperationQuantity>0 ? {nextOperationQuantity} : {}),
        ...(source.recorded.verdict==="NON_CONFORME" ? {
          destination:"QUARANTINE" as const, quarantineRemainingQuantity:remaining,
          quarantineLocationCode:quarantine?.quarantineLocationCode, quarantineLocationId:quarantine?.quarantineLocationId,
          ...(quarantineLabels ? {quarantineLabels} : {}),
        } : {}),
      } } : {}),
    };
  });
  const proofBlock = returnProofBlock(details);
  const pending = sources.some(source => !source.recorded);
  let formalQualityRequired: boolean | undefined;
  let validationBlock: { code: string; message: string; details?: unknown } | undefined = proofBlock;
  if (!proofBlock && sources.length) {
    if (pending) {
      formalQualityRequired = false;
      try { await readSubcontractOperatorReleaseContext(pool, lineId, details); }
      catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) throw error;
        validationBlock = { code:error.code, message:error.message, details:error.details };
      }
    } else {
      const processing = await readProcessingLine(pool, lineId, receptionId);
      formalQualityRequired = processing.accepted + 1e-9 < details.reduce((sum, item) => sum + inspectedGoodQuantity(item), 0);
    }
  }
  const last = details.find(item => !item.recorded);
  const bags = last && details.filter(item => !item.recorded).length === 1 && mayReceive
    ? await treatmentBags(pool,last.ofId,last.operationId) : undefined;
  return { version: line.version, ...(bags ? { bags:{ ...bags, previousGood:details.reduce((sum,item) => sum + inspectedGoodQuantity(item),0) } } : {}),
    ...plans, ...(line.instructions?.length ? {instructions: line.instructions} : {}), canRecord: mayReceive && !proofBlock && ["OPEN","CLOSED"].includes(line.status) && pending,
    reopenRequired: false, sources,
    ...(validationBlock ? { validationBlock } : {}),
    ...(formalQualityRequired === undefined ? {} : { formalQualityRequired }) };
}

async function readPaperProof(tx: Queryable, proof: AutocontrolProof | PaperDepartureProof) {
  if ("source" in proof) return readPinnedWorkshopPaperScan(tx, proof);
  const doc = (await tx.query<AutocontrolScanFile>(
    "SELECT storage_path,mime_type,size_bytes::text,sha256 FROM public.quality_documents " +
    "WHERE id=$1::uuid AND entity_type='CONTROL' AND entity_id=$2::uuid AND removed_at IS NULL AND confidentiality<>'RESTRICTED'",
    [proof.documentId ?? null, proof.controlId],
  )).rows[0];
  if (!doc || doc.sha256?.toLowerCase() !== proof.documentSha256) {
    throw new HttpError(409, "SUBCONTRACT_RETURN_SCAN_UNAVAILABLE", "La fiche vérifiée au départ n’est plus disponible. Contactez Qualité.");
  }
  const { bytes } = await readVerifiedAutocontrolScan(doc, false);
  return { bytes, mimeType: doc.mime_type };
}

export async function readReceiptReturnDocument(receptionId: string, lineId: string, issueId: string, documentId: string) {
  await readReturnLine(pool, receptionId, lineId);
  const source = (await readSubcontractReturnSources(pool, lineId)).find(item => item.issueId === issueId);
  const proof = source?.proofs.find(item => item.mode === "PAPER" && item.documentId === documentId);
  if (!proof) throw new HttpError(404, "SUBCONTRACT_RETURN_SCAN_NOT_FOUND", "Fiche d’autocontrôle introuvable pour ce retour.");
  return readPaperProof(pool, proof);
}

export async function recordReceiptReturnControl(receptionId: string, lineId: string, body: SubcontractReturnControlBody, actor: QualityActor) {
  const command = { ...body, receptionId, lineId };
  // A replay returns the stored command response without invoking this callback.
  // Never send the same automatic print request again after a lost response.
  let applied = false;
  const response = await consumableCommand({}, commandType, command, actor, async tx => {
    applied = true;
    if (body.settlement) await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    const line = await readReturnLine(tx, receptionId, lineId, true);
    if (!["OPEN","CLOSED"].includes(line.status)) throw new HttpError(409, "RECEIPT_NOT_OPEN", "La réception annulée ne peut pas être contrôlée.");
    if (line.version !== body.expectedVersion) throw new HttpError(409, "RECEIPT_PROCESSING_CHANGED", "Relisez la ligne avant de confirmer le contrôle.");
    const origins = await readSubcontractReturnSources(tx, lineId);
    const block = returnProofBlock(origins);
    if (block) throw new HttpError(409, block.code, block.message);
    const source = origins.find(item => item.issueId === body.sourceIssueId);
    if (!source || !line.lotId) throw new HttpError(409, "SUBCONTRACT_RETURN_PROOF_REQUIRED", "Rattachez le retour à son envoi avec autocontrôle vérifié.");
    if (source.recorded) throw new HttpError(409, "SUBCONTRACT_RETURN_CONTROL_EXISTS", "Ce retour a déjà été contrôlé.");

    const distribution = treatmentDistribution(source.quantity, body);
    if(body.settlement) {
      assertSettlementRequest(body.settlement,actor,origins.length,distribution.quantityIsolated);
      if (distribution.quantityGood<=0 || (body.settlement.kind==="DAMAGED" ? body.verdict!=="NON_CONFORME" : body.verdict!=="CONFORME"))
        throw new HttpError(409,"SUBCONTRACT_SETTLEMENT_INVALID","Vérifiez le tri avant de solder.");
    }
    if (distribution.quantityGood > 0 && line.instructions?.length && body.requirementsConfirmed !== true)
      throw new HttpError(422, "SUBCONTRACT_TREATMENT_CHECKS_REQUIRED", "Confirmez les contrôles de la commande de traitement pour les pièces bonnes.");
    const seen = new Set<string>();
    const measurements = body.measurements.map(measurement => {
      const key = [measurement.controlId, measurement.characteristicKey, measurement.sampleNo].join("/");
      const proof = source.proofs.find(item => item.controlId === measurement.controlId && item.mode === "DIGITAL");
      const reference = proof?.measurements.find(point => point.characteristicKey === measurement.characteristicKey &&
        point.sampleNo === measurement.sampleNo);
      if (seen.has(key) || !reference) throw new HttpError(422, "SUBCONTRACT_RETURN_MEASUREMENT_INVALID",
        "Choisissez une cote de l’autocontrôle d’origine et saisissez chaque cote une seule fois.");
      seen.add(key);
      const outOfBounds = (reference.minMm !== undefined && measurement.valueMm < reference.minMm - 1e-9) ||
        (reference.maxMm !== undefined && measurement.valueMm > reference.maxMm + 1e-9);
      return { ...measurement, reference, outOfBounds };
    });
    if (body.paperMeasurement && !source.proofs.some(proof => proof.mode === "PAPER")) {
      throw new HttpError(422, "SUBCONTRACT_RETURN_MEASUREMENT_INVALID", "Sélectionnez les cotes de l’autocontrôle numérique associé.");
    }
    if (body.verdict === "CONFORME" && (body.appearance === "NOK" || measurements.some(item => item.outOfBounds))) {
      throw new HttpError(422, "SUBCONTRACT_RETURN_VERDICT_INVALID", "Un aspect non conforme ou une cote hors tolérance doit être enregistré en non-conformité.");
    }
    if (body.verdict === "NON_CONFORME") {
      if (distribution.quantityGood > 0 && measurements.some(item => item.outOfBounds))
        throw new HttpError(422, "SUBCONTRACT_RETURN_GOOD_MEASUREMENT_INVALID", "Les cotes des pièces bonnes après tri doivent respecter les tolérances.");
      const rule = (await tx.query<{crp: boolean; treatment: boolean}>(`
        SELECT ${pinnedCrpSubcontractSql("l.commande_fournisseur_ligne_id","$2::uuid")} AS crp,
          EXISTS(SELECT 1 FROM public.articles_traitement t WHERE t.article_id=l.article_id) AS treatment
        FROM public.reception_fournisseur_lignes l WHERE l.id=$1::uuid AND ${treatmentReceiptLineSql("l")}`,
        [lineId,source.operationId])).rows[0];
      if (rule?.crp) await assertSubcontractReceiptDocuments(tx, receptionId, lineId, false);
      if (rule && (!rule.crp || rule.treatment)) await assertTreatmentReceiptDocuments(tx, receptionId, lineId);
      const paper = source.proofs.some(proof => proof.mode === "PAPER");
      const hasEvidence = Boolean(body.planMeasurements?.length)
        || (paper ? !!body.paperMeasurement : body.appearance === "NOK" || measurements.length > 0);
      if (!body.comment || !hasEvidence) throw new HttpError(422, "SUBCONTRACT_RETURN_NONCONFORMITY_EVIDENCE_REQUIRED",
        paper ? "Renseignez une cote relevée sur la pièce et un commentaire." : "Décrivez le défaut et relevez la cote si l’aspect est conforme.");
    }
    for (const proof of source.proofs) {
      if (proof.mode === "PAPER") await readPaperProof(tx, proof);
    }
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["quality-lot:" + line.lotId]);
    await tx.query("SELECT id FROM public.lots WHERE id=$1::uuid FOR UPDATE", [line.lotId]);
    let planMeasurements;
    if (body.planMeasurements?.length) {
      await lockReceiptPlanQualification(tx);
      const context = await readSubcontractOperatorReleaseContext(tx, lineId, origins, true);
      planMeasurements = validateStandalonePlanMeasurements(context.plans, source, body.planMeasurements);
    }
    if (body.verdict === "NON_CONFORME") {
      const current = await readProcessingLine(tx, lineId, receptionId);
      if (current.stocked > 0 || current.packed > 0 || current.transferred || current.reconciliationRequired)
        throw new HttpError(409, "SUBCONTRACT_RETURN_RECONCILIATION_REQUIRED", "Identifiez les positions historiques du retour avant de placer les pièces en prison.");
    }

    const measuredText = measurements.map(item => {
      const tolerance = [item.reference.minMm === undefined ? null : `mini ${item.reference.minMm}`,
        item.reference.maxMm === undefined ? null : `maxi ${item.reference.maxMm}`].filter(Boolean).join(", ");
      return `${item.reference.label}, échantillon ${item.sampleNo} : ${item.valueMm} mm (avant traitement ${item.reference.valueMm} mm${tolerance ? ", " + tolerance + " mm" : ""})${item.outOfBounds ? " · hors tolérance" : ""}`;
    });
    if (body.paperMeasurement) measuredText.unshift(`${body.paperMeasurement.label} : ${body.paperMeasurement.valueMm} mm (fiche manuscrite)`);
    for (const point of planMeasurements ?? [])
      measuredText.push(`${point.label}, échantillon ${point.sampleNo} : ${point.value} mm (plan de retour ${point.planCode})`);
    const description = [body.comment, body.appearance === "NOK" ? "Aspect au retour non conforme" : "Aspect au retour conforme", ...measuredText]
      .filter(Boolean).join("\n").slice(0, 10_000);
    const stockScope = { lineId, lotId: line.lotId, ofId: source.ofId, operationId: source.operationId,
      quantity: distribution.quantityIsolated, unit: source.unit, actor };
    const prison = body.verdict === "NON_CONFORME" ? await quarantineSubcontractReturn(tx, stockScope) : null;
    const nonConformityId = prison && distribution.disposition === "SUPPLIER_NC" ? await repoCreateNonConformityTx(tx, {
      audit: actor, isolatedQuantity: { qty: distribution.quantityIsolated, unit: source.unit }, body: {
      of_id: source.ofId, of_operation_id: source.operationId, lot_id: prison.lotId, reception_ligne_id: lineId,
      fournisseur_id: line.supplierId, status: "OPEN", severity: "MINOR", description,
    } }) : null;
    const destination = prison ? { destination: "QUARANTINE" as const, ...prison } : {};
    const result = { sourceIssueId: source.issueId, verdict: body.verdict, appearance: body.appearance, nonConformityId, ...distribution, ...destination };
    if (prison) await processingEvent(tx, lineId, actor, SUBCONTRACT_QUARANTINE_STOCK, { ...result, originId: source.originId,
      sourceLotId: line.lotId, quantity: distribution.quantityIsolated, unit: source.unit });
    const detail = { ...result, ...(body.settlement ? {settlement:body.settlement} : {}), lineId, receptionId, lotId: line.lotId, proofStatus: source.proofStatus, measurements,
      planMeasurements, paperMeasurement: body.paperMeasurement, comment: body.comment,
      ...(line.instructions?.length ? { requirementsConfirmed: body.requirementsConfirmed === true, instructions: line.instructions } : {}) };
    await processingEvent(tx, lineId, actor, SUBCONTRACT_RETURN_VERIFIED, detail);
    const correlations = (await tx.query<{ id: string; correlation_id: string }>(
      "SELECT id::text,correlation_id::text FROM public.quality_control WHERE id=ANY($1::uuid[])",
      [source.proofs.flatMap(proof => proof.controlId ? [proof.controlId] : [])],
    )).rows;
    for (const control of correlations) {
      await insertQualityEvent(tx, { entity_type: "CONTROL", entity_id: control.id, event_type: SUBCONTRACT_RETURN_VERIFIED,
        actor, old_values: null, new_values: detail, correlation_id: control.correlation_id,
        idempotency_key: body.idempotencyKey, rule_code: "SUBCONTRACT_RETURN_OPERATOR" });
    }
    const all = await readSubcontractReturnSources(tx, lineId);
    const pending = all.filter(item => !item.recorded).map(item => item.issueId);
    if (body.manual_bags?.length && (pending.length || all.every(item=>inspectedGoodQuantity(item) === 0)))
      throw new HttpError(409,"SUBCONTRACT_LABELS_NOT_READY","Vérifiez les pièces bonnes et toutes les origines avant la répartition des sachets.");
    if (pending.length) return { ...result, pendingOrigins: pending };
    if (all.every(item => inspectedGoodQuantity(item) === 0)) {
      await closeTreatmentReception(tx, receptionId, actor);
      return { ...result, formalQualityRequired: false, releasedQuantity: 0 };
    }
    await lockReceiptPlanQualification(tx);
    const scope = await readSubcontractOperatorReleaseContext(tx, lineId, all);
    const release = await releaseVerifiedSubcontractReturn(tx, {
      scope, lineId, idempotencyKey: body.idempotencyKey, sources: all, actor,
    });
    if (!release) throw new HttpError(409,"SUBCONTRACT_RETURN_RELEASE_NOT_READY","Contrôlez l’aspect de toutes les origines avant de libérer le retour.");
    const routing = await routeConformingSubcontractReturn(tx, { ...stockScope,
      quantity: release.releasedQuantity, unit: scope.unit, receptionId,
      sources: all.map(item => ({ ...item, quantity: inspectedGoodQuantity(item) })).filter(item => item.quantity > 0),
      idempotencyKey: body.idempotencyKey, manualBags:body.manual_bags });
    let settlement;
    if (body.settlement?.kind === "DAMAGED" && nonConformityId) {
      await processingEvent(tx,lineId,actor,"SUBCONTRACT_SETTLEMENT_REQUESTED",{
        originId:source.originId, nonConformityId, settlement:body.settlement,
      });
      settlement={orderClosed:false,phaseClosed:false,waitingForDisposition:true};
    } else if (body.settlement) {
      settlement=await settleSubcontractTx(tx,source.originId,lineId,body.settlement,actor);
    }
    return { ...result, formalQualityRequired: false, releasedQuantity: release.releasedQuantity, ...routing, ...(settlement ? {settlement} : {}) };
  }, { stockLaneTopology: true });
  return applied ? response : { ...response, idempotent_replay: true };
}
