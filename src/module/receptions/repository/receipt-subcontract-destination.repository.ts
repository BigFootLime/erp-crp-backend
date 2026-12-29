import { packagingForOfSql, quarantineBatches } from "../../production/repository/receipt-packaging.repository";
import type { OfReceiptBodyDTO } from "../../production/validators/production.validators";
import { readOfDeliveryAffairs } from "../../production/repository/of-document-commercial.repository";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { generateStockLotCode } from "../../../shared/codes/stock-lot-code.service";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { HttpError } from "../../../utils/httpError";
import { readSubcontractPredecessorsTx } from "../../commande-fournisseur/repository/subcontract-purchase.repository";
import { provisionalServiceQuantity } from "../../planning/domain/procurement-forecast";
import { createOfReceiptTx } from "../../production/repository/production-receipts.repository";
import type { QualityActor } from "../../qualite/repository/quality-360.repository";
import { createPostedStockMovementForDisposition } from "../../qualite/repository/qualite.repository";
import { evaluateDerogationUsage, type DerogationState } from "../../qualite/domain/quality-release";
import { qualityRequestHash } from "../../qualite/domain/quality-policy";
import { getActiveStockLaneDestinationsTx } from "../../stock/repository/stock-lane-routing.repository";
import { repoCreateMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import { autoTransferConformingSubcontractReturn, readSubcontractSuccessors } from "../../subcontract/subcontract-flow.service";
import { readSubcontractReturnSources } from "../../subcontract/subcontract-return-proof.repository";
import { closeDeliveredTreatments } from "../../subcontract/subcontract-operation-completion.repository";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { assertReceiptProcessingClosed } from "./receipt-processing-guard";
import { processingEvent } from "./receipt-processing.repository";
import { SUBCONTRACT_CUSTOMER_RELEASE, SUBCONTRACT_FINISHED_LOT, SUBCONTRACT_FINISHED_STOCK, SUBCONTRACT_QUARANTINE_STOCK,
  SUBCONTRACT_WIP_RELEASED } from "./receipt-subcontract-stock-evidence";

type Sources = Awaited<ReturnType<typeof readSubcontractReturnSources>>;
type ReturnStock = { lineId: string; lotId: string; ofId: number; operationId: string; quantity: number; unit: string; actor: QualityActor };

async function readOperation(tx: PoolClient, ofId: number, operationId: string) {
  const row = (await tx.query<{
    final: boolean; status: string; operation_status: string; quantity: number; piece_id: string;
    article_id: string | null; version_id: string | null; packaging_policy: unknown;
  }>(`SELECT o.quantite_lancee::float8 AS quantity,o.statut::text AS status,op.status::text AS operation_status,
      o.piece_technique_id::text AS piece_id,o.article_id::text,o.piece_technique_version_id::text AS version_id,
      ${packagingForOfSql("o")} AS packaging_policy,
      op.id=(SELECT route.id FROM public.of_operations route WHERE route.of_id=o.id AND route.status::text<>'CANCELLED'
        AND(route.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=route.revision_id AND r.statut='ACTIVE'))
        ORDER BY route.phase DESC,route.id DESC LIMIT 1) AS final
    FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
    WHERE op.id=$1::uuid AND op.of_id=$2 AND op.status::text<>'CANCELLED'
      AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
    FOR UPDATE OF o,op`, [operationId, ofId])).rows[0];
  if (!row) throw new HttpError(409, "SUBCONTRACT_OPERATION_INVALID", "L’opération traitée n’appartient plus à la gamme active de l’OF.");
  return row;
}

async function createReturnLot(tx: PoolClient, input: ReturnStock, operation: Awaited<ReturnType<typeof readOperation>>, status: "LIBERE" | "QUARANTAINE", note?: string) {
  const article = (await tx.query<{ id: string; category: string }>(`SELECT a.id::text,a.article_category AS category
    FROM public.articles a WHERE a.stock_managed AND a.is_active AND upper(trim(a.unite))=upper(trim($3))
      AND ((a.article_category='fabrique' AND a.piece_technique_id=$1::uuid
        AND ($2::uuid IS NULL OR a.id=$2::uuid))
        OR ($4 AND a.id=(SELECT article_id FROM public.lots WHERE id=$5::uuid) AND a.article_category IN('fabrique','achat')))
    ORDER BY (a.article_category='fabrique' AND a.piece_technique_id=$1::uuid) DESC,a.updated_at DESC,a.id
    LIMIT 1 FOR SHARE`, [operation.piece_id, operation.article_id, input.unit, status === "QUARANTAINE", input.lotId])).rows[0];
  if (!article) throw new HttpError(409, "SUBCONTRACT_FINISHED_ARTICLE_REQUIRED", "Configurez l’article fabriqué et son unité de stock sur le dossier OF.");
  const code = await generateStockLotCode(tx, article.category);
  const lot = (await tx.query<{ id: string }>(`INSERT INTO public.lots(article_id,lot_code,supplier_lot_code,received_at,expiry_at,
      client_proprietaire_id,piece_technique_version_id,lot_status,lot_status_note,created_by,updated_by)
    SELECT $1::uuid,$2,l.supplier_lot_code,l.received_at,l.expiry_at,l.client_proprietaire_id,$3::uuid,$4,$5,$6,$6
    FROM public.lots l WHERE l.id=$7::uuid RETURNING id::text`, [article.id, code,
    article.category === "fabrique" ? operation.version_id : null, status,
    note ?? (status === "LIBERE" ? "Retour de traitement conforme. Contrôle du lot d’origine." : "Retour de traitement non conforme. En prison."),
    input.actor.user_id, input.lotId])).rows[0];
  const correlation = randomUUID();
  await tx.query(`INSERT INTO public.stock_lot_genealogy_edges(parent_lot_id,child_lot_id,operation_type,qty_contributed,unit_code,correlation_id,created_by)
    VALUES($1::uuid,$2::uuid,'TRANSFORM',$3,$4,$5::uuid,$6)`,
  [input.lotId, lot.id, input.quantity, input.unit, correlation, input.actor.user_id]);
  return { id: lot.id, articleId: article.id, lotCode: code };
}

export async function quarantineSubcontractReturn(tx: PoolClient, input: ReturnStock) {
  const destinations = (await tx.query<{ locationId: string; locationCode: string; magasinId: string; emplacementId: number }>(
    `SELECT e.location_id::text AS "locationId",e.code AS "locationCode",e.magasin_id::text AS "magasinId",e.id::int AS "emplacementId"
     FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id JOIN public.locations l ON l.id=e.location_id
     WHERE e.location_type='QUARANTINE' AND e.is_active AND m.is_active AND e.allow_inbound AND e.allow_outbound
       AND NOT e.is_scrap AND l.warehouse_id IS NOT NULL ORDER BY e.id FOR SHARE OF e,m`)).rows;
  if (destinations.length !== 1)
    throw new HttpError(409, "SUBCONTRACT_QUARANTINE_LOCATION_REQUIRED", "Configurez un seul emplacement Prison actif autorisant les entrées et les sorties.");
  const destination = destinations[0];
  const operation = await readOperation(tx, input.ofId, input.operationId);
  const lot = await createReturnLot(tx, input, operation, "QUARANTAINE");
  const key = `subcontract-prison:${lot.id}`;
  const created = await repoCreateMovement({
    movement_type: "IN", source_document_type: "RECEPTION_FOURNISSEUR", source_document_id: input.lineId,
    reason_code: "SUBCONTRACT_QUARANTINE", notes: "Mise en prison après constat au retour de traitement",
    idempotency_key: `${key}:create`, lines: [{ article_id: lot.articleId, lot_id: lot.id, qty: input.quantity, unite: input.unit,
      dst_magasin_id: destination.magasinId, dst_emplacement_id: destination.emplacementId }],
  }, input.actor, { client: tx, trusted_source_flow: true });
  const posted = await repoPostMovement(created.movement.id, {}, input.actor, `${key}:post`, tx);
  if (posted?.movement.status !== "POSTED") throw new Error("SUBCONTRACT_QUARANTINE_MOVEMENT_NOT_POSTED");
  return { lotId: lot.id, movementId: posted.movement.id, quarantineLocationCode: destination.locationCode,
    quarantineLocationId: destination.locationId,
    quarantineLabels: { qualityStatus: "QUARANTAINE" as const, ofId: input.ofId, lotId: lot.id, lotCode: lot.lotCode,
      movementId: posted.movement.id, unit: input.unit, batches: quarantineBatches(operation.packaging_policy, input.quantity) } };
}

export async function routeConformingSubcontractReturn(tx: PoolClient, input: ReturnStock & {
  receptionId: string; sources: Sources; idempotencyKey: string;
  acceptedLot?: { id: string; articleId: string };
  customerId?: string;
  supplierMaterial?: true;
  manualBags?: OfReceiptBodyDTO["manual_bags"];
}) {
  const operation = await readOperation(tx, input.ofId, input.operationId);
  const successors = await readSubcontractSuccessors(tx, input.operationId);
  if (!operation.final || successors.length) {
    if (input.manualBags?.length) throw new HttpError(409,"SUBCONTRACT_WIP_NO_PACKAGING","Ce retour poursuit sa gamme sans mise en stock finale.");
    const result = { destination: "NEXT_OPERATION" as const };
    if (!input.acceptedLot) await processingEvent(tx, input.lineId, input.actor, SUBCONTRACT_WIP_RELEASED, {
      ...result, originIds: input.sources.map(origin => origin.originId), quantity: input.quantity,
    });
    if (successors.length === 1 && !input.acceptedLot && !input.supplierMaterial) {
      await autoTransferConformingSubcontractReturn(tx, { operationId: input.operationId, lineId: input.lineId,
        originIds: input.sources.map(origin => origin.originId), successorId: successors[0].id, actor: input.actor.user_id });
      await closeTreatmentReception(tx, input.receptionId, input.actor);
    }
    return result;
  }
  if (!["EN_COURS", "EN_PAUSE"].includes(operation.status) || ["BLOCKED", "DONE"].includes(operation.operation_status))
    throw new HttpError(409, "SUBCONTRACT_TERMINAL_OPERATION_NOT_ACTIVE", "Le retour terminal ne peut pas être imputé sur cette opération.");
  if (!(await tx.query("SELECT to_regprocedure('public.subcontract_finished_receipt_stock_quantity(uuid)') IS NOT NULL AS installed")).rows[0].installed)
    throw new HttpError(409, "SUBCONTRACT_TERMINAL_RECEIPT_NOT_INSTALLED", "Le stockage des retours de fin de gamme doit être installé.");
  const source = (await getActiveStockLaneDestinationsTx(tx))?.find(lane => lane.lane === "FREE");
  if (!source) throw new HttpError(409, "SUBCONTRACT_STOCK_LANES_REQUIRED", "Configurez les trois pistes de stock avant de valider le retour de la dernière opération.");
  if (input.unit.trim().toUpperCase() !== "U" || !Number.isInteger(input.quantity))
    throw new HttpError(422, "SUBCONTRACT_FINISHED_UNIT_REQUIRED", "Validez le retour terminal en nombre entier de pièces.");

  const posted = (await tx.query<{ previous: number; unlinked: number; manual: boolean }>(`SELECT
    COALESCE(sum(r.qty_ok) FILTER(WHERE e.id IS NOT NULL),0)::float8 AS previous,
    COALESCE(sum(r.qty_ok) FILTER(WHERE e.id IS NULL),0)::float8 AS unlinked,
    EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id=$2::uuid) AS manual
    FROM public.of_receipts r LEFT JOIN public.reception_processing_events e ON e.event_type=$3 AND e.details->>'productionReceiptId'=r.id::text
    WHERE r.of_id=$1`, [input.ofId, input.operationId, SUBCONTRACT_FINISHED_STOCK])).rows[0];
  const target = provisionalServiceQuantity(operation.quantity, await readSubcontractPredecessorsTx(tx, input.operationId));
  if (posted.manual || posted.unlinked || posted.previous + input.quantity > target.quantity + 1e-9)
    throw new HttpError(409, "SUBCONTRACT_FINISHED_RECONCILIATION_REQUIRED", "Rapprochez les réceptions et déclarations OF existantes avant d’imputer ce retour.");

  const lot = input.acceptedLot ?? await createReturnLot(tx, input, operation, "LIBERE");
  if (!input.acceptedLot) await processingEvent(tx, input.lineId, input.actor, SUBCONTRACT_FINISHED_LOT,
    { sourceLotId: input.lotId, stockLotId: lot.id, quantity: input.quantity, operationId: input.operationId });
  const version = (await tx.query<{ updated_at: string }>(`UPDATE public.ordres_fabrication SET
    quantite_bonne=$2,updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1 RETURNING updated_at::text`,
  [input.ofId, posted.previous + input.quantity, input.actor.user_id])).rows[0].updated_at;
  const affairs = (await readOfDeliveryAffairs(tx,input.ofId)).map(({affaire_id,reference})=>({affaire_id,reference}));
  const receipt = await createOfReceiptTx(tx, {
    of_id: input.ofId, idempotency_key: input.idempotencyKey, audit: input.actor, treatmentReturn: true,
    body: { manual_bags:input.manualBags, article_id: lot.articleId, qty_ok: input.quantity, qty_scrap: 0, qty_rework: 0, unite: input.unit,
      location_id: source.location_id, lot_id: lot.id, lot_mode: "EXISTING", quality_status: "LIBERE",
      expected_of_updated_at: new Date(version).toISOString(), commentaire: input.acceptedLot
        ? "Retour terminal accepté sous dérogation client" : "Retour conforme de la dernière opération de traitement" },
  });
  if (input.customerId) {
    const holds = receipt.lane_distribution?.destinations ?? [];
    if (!holds.length || holds.some(destination => destination.lane !== "DELIVERY"))
      throw new HttpError(409, "SUBCONTRACT_CONCESSION_CUSTOMER_DEMAND_REQUIRED",
        "La quantité acceptée doit être intégralement affectée à une livraison de ce client.");
    const reservationIds = holds.flatMap(destination => destination.reservations.map(reservation => reservation.reservation_id));
    const wrongCustomer = await tx.query(`SELECT 1 FROM public.stock_reservations s
      LEFT JOIN public.commande_ligne_affaire_allocation a ON a.id=s.commande_ligne_affaire_allocation_id
      LEFT JOIN public.commande_client c ON c.id=a.commande_id
      WHERE s.id=ANY($1::uuid[]) AND c.client_id IS DISTINCT FROM $2 LIMIT 1`, [reservationIds, input.customerId]);
    if (!reservationIds.length || wrongCustomer.rowCount)
      throw new HttpError(409, "SUBCONTRACT_CONCESSION_CUSTOMER_DEMAND_REQUIRED", "La réservation doit appartenir au client qui a accepté la dérogation.");
  }
  const result = { destination: "FINISHED_STOCK" as const, productionReceiptId: receipt.receipt_id,
    stockLotId: lot.id, laneDistribution: receipt.lane_distribution,
    ...(receipt.label_batches?.length ? {labels: { qualityStatus:"LIBERE" as const, ofId:input.ofId, lotId:lot.id, lotCode:receipt.lot_code,
      movementId:receipt.stock_movement_id, unit:input.unit, batches:receipt.label_batches, affairs }} : {}) };
  await processingEvent(tx, input.lineId, input.actor, SUBCONTRACT_FINISHED_STOCK, { ...result, operationId: input.operationId,
    originIds: input.sources.map(origin => origin.originId),
    originQuantities: Object.fromEntries(input.sources.map(origin => [origin.originId, origin.quantity])),
    ...(input.supplierMaterial ? {materialProvider:"SUPPLIER",sourceLotId:input.lotId} : {}),
    quantity: input.quantity, stockMovementId: receipt.stock_movement_id });
  if (!input.acceptedLot && !input.supplierMaterial) {
    await closeTreatmentReception(tx, input.receptionId, input.actor);
    await closeDeliveredTreatments(tx, input.lineId, input.operationId, input.actor.user_id, "Retour terminal entièrement contrôlé et entré en stock");
  }
  return result;
}

export async function releaseCustomerAcceptedSubcontractReturn(tx: PoolClient, concession: DerogationState & {
  non_conformity_id: string | null; derogation_type: string; client_id: string | null; customer_agreement_reference: string | null;
}, actor: QualityActor) {
  if (concession.derogation_type !== "CONCESSION" || !concession.non_conformity_id) return;
  const quarantined = (await tx.query<{
    line_id: string; receipt_id: string; origin_id: string; lot_id: string; of_id: number; operation_id: string;
    unit: string; client_id: string | null; article_id: string; piece_id: string; version_id: string | null;
    magasin_id: string; emplacement_id: number; available: number; lot_status: string;
  }>(`SELECT line.id::text AS line_id,line.reception_id::text AS receipt_id,origin.id::text AS origin_id,
      prison.id::text AS lot_id,production.id::int AS of_id,phase.id::text AS operation_id,e.details->>'unit' AS unit,
      COALESCE(c.client_id,production.client_id) AS client_id,prison.article_id::text,production.piece_technique_id::text AS piece_id,
      production.piece_technique_version_id::text AS version_id,place.magasin_id::text,place.id::int AS emplacement_id,
      (balance.qty_total-balance.qty_reserved-balance.qty_depreciated)::float8 AS available,prison.lot_status
    FROM public.non_conformity nc JOIN public.reception_processing_events e ON e.receipt_line_id=nc.reception_ligne_id
      AND e.event_type=$2 AND e.details->>'nonConformityId'=nc.id::text AND e.details->>'lotId'=nc.lot_id::text
    JOIN public.reception_fournisseur_lignes line ON line.id=e.receipt_line_id
    JOIN public.reception_subcontract_origins origin ON origin.id=(e.details->>'originId')::uuid AND origin.receipt_line_id=line.id
    JOIN public.subcontract_work_packages p ON p.id=origin.package_id AND p.status<>'CANCELLED'
      AND p.supplier_order_line_id=line.commande_fournisseur_ligne_id AND p.of_operation_id=nc.of_operation_id
    JOIN public.of_operations phase ON phase.id=p.of_operation_id AND phase.of_id=nc.of_id
    JOIN public.ordres_fabrication production ON production.id=phase.of_id
    LEFT JOIN public.commande_client c ON c.id=production.commande_id
    JOIN public.lots prison ON prison.id=nc.lot_id
    JOIN public.stock_batches balance ON balance.lot_id=prison.id
    JOIN public.stock_levels level ON level.id=balance.stock_level_id
    JOIN public.emplacements place ON place.location_id=level.location_id AND place.location_type='QUARANTINE'
      AND place.location_id::text=e.details->>'quarantineLocationId'
    WHERE nc.id=$1::uuid AND nc.status::text NOT IN('CANCELLED','CLOSED') FOR UPDATE OF nc,line,prison,level,balance`,
    [concession.non_conformity_id, SUBCONTRACT_QUARANTINE_STOCK])).rows[0];
  if (!quarantined) {
    const known = await tx.query(`SELECT 1 FROM public.reception_processing_events e
      WHERE e.event_type=$2 AND e.details->>'nonConformityId'=$1`, [concession.non_conformity_id, SUBCONTRACT_QUARANTINE_STOCK]);
    if (known.rowCount) throw new HttpError(409, "SUBCONTRACT_CONCESSION_QUARANTINE_CHANGED", "Vérifiez la position physique du lot isolé.");
    return;
  }
  if (!concession.customer_agreement_reference?.trim()) {
    throw new HttpError(422, "SUBCONTRACT_CONCESSION_AGREEMENT_REQUIRED",
      "L’accord du client manque pour cette pièce isolée. Refusez la demande puis créez une dérogation avec la référence de l’accord.");
  }
  const quantity = concession.max_qty;
  if (!quantity || !Number.isInteger(quantity) || quantity <= 0 || !concession.client_id || concession.client_id !== quarantined.client_id
    || concession.lot_id !== quarantined.lot_id || (concession.of_id && concession.of_id !== String(quarantined.of_id)))
    throw new HttpError(422, "SUBCONTRACT_CONCESSION_SCOPE_REQUIRED", "Identifiez le client de l’OF, le lot en prison et le nombre exact de pièces acceptées.");
  const usage = evaluateDerogationUsage({ derogation: { ...concession, status: "APPROVED" }, qty: quantity, at: new Date(),
    context: { lot_id: quarantined.lot_id, of_id: String(quarantined.of_id), article_id: quarantined.article_id,
      piece_technique_id: quarantined.piece_id, piece_version_id: quarantined.version_id, commande_id: null,
      bon_livraison_id: null, unit: quarantined.unit } });
  if (!usage.allowed) throw new HttpError(409, usage.code, usage.message);
  if (!["QUARANTAINE","EN_ATTENTE","BLOQUE"].includes(quarantined.lot_status) || quantity > quarantined.available)
    throw new HttpError(409, "SUBCONTRACT_CONCESSION_QUARANTINE_CHANGED", "La prison ne contient plus exactement la quantité à libérer.");
  const source = (await readSubcontractReturnSources(tx, quarantined.line_id)).find(item => item.originId === quarantined.origin_id);
  if (!source || source.proofStatus === "MISSING" || source.proofStatus === "UNDETERMINED"
    || source.recorded?.nonConformityId !== concession.non_conformity_id)
    throw new HttpError(409, "SUBCONTRACT_CONCESSION_ORIGIN_CHANGED", "Vérifiez le contrôle opérateur à l’origine du lot isolé.");

  const input = { lineId: quarantined.line_id, lotId: quarantined.lot_id, ofId: quarantined.of_id,
    operationId: quarantined.operation_id, quantity, unit: quarantined.unit, actor };
  const operation = await readOperation(tx, input.ofId, input.operationId);
  const lot = await createReturnLot(tx, input, operation, "LIBERE", "Lot partiel accepté sous dérogation client.");
  const movement = await createPostedStockMovementForDisposition(tx, {
    movement_type: "OUT", lot_id: quarantined.lot_id, qty: quantity, unite: input.unit, src_magasin_id: quarantined.magasin_id,
    src_emplacement_id: quarantined.emplacement_id, source_document_type: "NON_CONFORMITY",
    source_document_id: concession.non_conformity_id, reason_code: "SUBCONTRACT_CUSTOMER_CONCESSION",
    notes: `Accord client ${concession.customer_agreement_reference}`, audit: actor, idempotency_key: `subcontract-concession:${concession.id}`,
  });
  const note = `Accord client ${concession.customer_agreement_reference} sur ${quantity} ${input.unit}. Verdict non conforme conservé.`;
  const reference = await generateTransactionalBusinessCode(tx, { prefix: "CQ" });
  const control = (await tx.query<{ id: string; correlation_id: string }>(`INSERT INTO public.quality_control(reference,control_type,status,result,
    controlled_by,validated_by,validation_date,source_type,source_id,trigger_type,of_id,operation_id,piece_technique_id,
    lot_id,article_id,unite,qty_population,qty_controlled,qty_conforming,qty_released,verdict,verdict_computed,comments,created_by,updated_by)
    VALUES($1,'RECEPTION','VALIDATED','NOK',$2,$2,now(),'LOT',$3::uuid::text,'RECHECK',$4,$5::uuid,$6::uuid,$3::uuid,$7::uuid,
      $8,$9,$9,$9,$9,'NON_CONFORME','NON_CONFORME',$10,$2,$2) RETURNING id::text,correlation_id::text`,
    [reference,actor.user_id,lot.id,input.ofId,input.operationId,operation.piece_id,lot.articleId,input.unit,quantity,note])).rows[0];
  const decision = (await tx.query<{ id: string }>(`INSERT INTO public.quality_release_decision(quality_control_id,decision,object_type,
    object_id,qty,unite,verdict,derogation_id,justification,decided_by,executed_by,preview_sha256,idempotency_key,correlation_id)
    VALUES($1::uuid,'FULL','LOT',$2::uuid,$3,$4,'NON_CONFORME',$5::uuid,$6,$7,$7,$8,$5::uuid::text,$9::uuid) RETURNING id::text`,
    [control.id,lot.id,quantity,input.unit,concession.id,note,actor.user_id,
      qualityRequestHash("subcontract.customer-concession", {concessionId:concession.id, lotId:lot.id, quantity}),control.correlation_id])).rows[0];
  await tx.query(`INSERT INTO public.non_conformity_dispositions(non_conformity_id,disposition_type,qty,unite,comment,
    decided_by,decided_at,stock_movement_id,created_by,updated_by)
    VALUES($1::uuid,'USE_AS_IS',$2,$3,$4,$5,now(),$6::uuid,$5,$5)`,
    [concession.non_conformity_id,quantity,input.unit,note,actor.user_id,movement.movement_id]);
  const routing = await routeConformingSubcontractReturn(tx, { ...input, receptionId: quarantined.receipt_id,
    sources: [{...source,quantity}], idempotencyKey: concession.id, acceptedLot: lot, customerId: concession.client_id });
  const result = { ...routing, stockLotId: lot.id, originId: source.originId, sourceIssueId: source.issueId,
    quarantineLotId: input.lotId, quarantineOutboundMovementId: movement.movement_id, quantity, unit: input.unit,
    qualityControlId: control.id, releaseDecisionId: decision.id, derogationId: concession.id };
  await processingEvent(tx, input.lineId, actor, SUBCONTRACT_CUSTOMER_RELEASE, result);
  return result;
}

export async function routeQualityReleasedSubcontractReturn(tx: PoolClient, input: {
  lineId: string; lotId: string; quantity: number; unit: string; actor: QualityActor; idempotencyKey: string;
}) {
  const sources = await readSubcontractReturnSources(tx, input.lineId);
  const first = sources[0];
  if (!first || sources.some(source => source.proofStatus === "MISSING" || source.proofStatus === "UNDETERMINED"
    || source.recorded?.verdict !== "CONFORME" || source.recorded.appearance !== "OK"
    || source.ofId !== first.ofId || source.operationId !== first.operationId)) return;
  const row = (await tx.query<{ id: string; qty: number; conversion: number; qty_origins: number; historically_processed: boolean }>(`
    SELECT r.reception_id::text AS id,r.qty_received::float8 AS qty,COALESCE(r.stock_conversion_coef,1)::float8 AS conversion,
      (SELECT COALESCE(sum(origin.quantity),0) FROM public.reception_subcontract_origins origin WHERE origin.receipt_line_id=r.id)::float8 AS qty_origins,
      (EXISTS(SELECT 1 FROM public.reception_processing_events e WHERE e.receipt_line_id=r.id
        AND e.event_type IN ($3,$4,$5)) OR EXISTS(SELECT 1 FROM public.reception_packaging p WHERE p.receipt_line_id=r.id)) AS historically_processed
    FROM public.reception_fournisseur_lignes r WHERE r.id=$1::uuid AND r.lot_id=$2::uuid AND NOT r.processing_reconciliation_required`,
    [input.lineId, input.lotId, SUBCONTRACT_FINISHED_LOT, SUBCONTRACT_FINISHED_STOCK, SUBCONTRACT_WIP_RELEASED])).rows[0];
  if (!row || row.historically_processed || Math.abs(row.qty * row.conversion - input.quantity) > 1e-9
    || Math.abs(row.qty - row.qty_origins) > 1e-9 || Math.abs(sources.reduce((sum, source) => sum + source.quantity, 0) - row.qty) > 1e-9) return;
  await routeConformingSubcontractReturn(tx, { ...input, receptionId: row.id, sources, ofId: first.ofId, operationId: first.operationId });
}

export async function closeTreatmentReception(tx: PoolClient, receptionId: string, actor: QualityActor) {
  const mixed = await tx.query(`SELECT 1 FROM public.reception_fournisseur_lignes l
    LEFT JOIN public.commande_fournisseur_ligne purchase ON purchase.id=l.commande_fournisseur_ligne_id
    WHERE l.reception_id=$1::uuid AND purchase.type IS DISTINCT FROM 'SOUS_TRAITANCE' LIMIT 1`, [receptionId]);
  if (mixed.rowCount) return;
  try { await assertReceiptProcessingClosed(tx, { receptionId }); }
  catch (error) {
    if (error instanceof HttpError && error.code === "RECEIPT_PROCESSING_OPEN") return;
    throw error;
  }
  const closed = await tx.query(`UPDATE public.receptions_fournisseurs SET status='CLOSED',updated_at=now(),updated_by=$2
    WHERE id=$1::uuid AND status='OPEN' AND confirmation_state IS DISTINCT FROM 'DRAFT' RETURNING id`, [receptionId, actor.user_id]);
  if (closed.rowCount) await repoInsertAuditLog({ tx, ...actor, body: { event_type: 'ACTION',
    action: 'receptions.status.close_after_stock', entity_type: 'RECEPTION_FOURNISSEUR', entity_id: receptionId,
    details: { status: 'CLOSED', reason: 'Retour de traitement intégralement mis en stock' } } });
}
