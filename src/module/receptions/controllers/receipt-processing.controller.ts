import { roleHasStrictCommandeFournisseurCapability } from "../../commande-fournisseur/domain/commande-fournisseur-rbac";
import { readReturnPrintReference } from "../repository/receipt-return-labels.repository";
import type { Request } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../utils/asyncHandler";
import { HttpError } from "../../../utils/httpError";
import { buildAuditContext } from "../../production/controllers/production.controller";
import { consumableAccountRights } from "../../stock/domain/consumable-access";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { withTreatmentTransfer } from "../domain/receipt-processing";
import { withReceiptBarLabels } from "../domain/receipt-bar-labels";
import * as repo from "../repository/receipt-processing.repository";
import * as schema from "../validators/receipt-processing.validators";
import { repoCreateStockReceipt } from "../repository/receptions.repository";
import { stockToolReceipt } from "../repository/receipt-tool-stock.repository";
import { bindReceiptSubcontract } from "../repository/receipt-subcontract.repository";
import { recordReceiptOperatorControl } from "../repository/receipt-operator-control.repository";
import { recordSupplierSubcontractControl } from "../repository/receipt-subcontract-supplier.repository";
import { readReceiptReturnControl, readReceiptReturnDocument, recordReceiptReturnControl } from "../repository/receipt-return-control.repository";

export async function requireReceiptProcessingAccess(
  req: Request,
  write = false,
) {
  const rights = await consumableAccountRights(req);
  if (!(write ? rights.receive : rights.documents))
    throw new HttpError(
      403,
      "RECEIPT_PROCESSING_FORBIDDEN",
      "Les droits de réception sont nécessaires pour cette action.",
    );
  return rights;
}
export async function requireTreatmentReturnAccess(req: Request, write = false) {
  const rights = await consumableAccountRights(req);
  if (!rights.treatmentReturn && (write || !rights.documents))
    throw new HttpError(403, "RECEIPT_PROCESSING_FORBIDDEN", "Les droits de réception sont nécessaires pour ce retour de traitement.");
  return rights;
}

const receiptLineParams = z.object({ id: z.string().guid(), lineId: z.string().guid() });
function ids(req: Request) {
  const { id, lineId } = receiptLineParams.parse(req.params);
  return [id, lineId] as const;
}
function processingResponseLine(req: Request, line: repo.ProcessingLine, canReceive: boolean) {
  const visibleLine = req.terminal ? { ...line, operatorControl: undefined } : line;
  const showTransfers = req.headers.accept?.split(",").some(entry =>
    entry.trim().split(";")[0] === "application/vnd.cerp.receipt-processing.v2+json"
  ) ?? false;
  return withTreatmentTransfer({
    ...visibleLine, allowedActions: repo.receiptAllowedActions(visibleLine, canReceive),
  }, showTransfers);
}
function treatmentResponseLine(req: Request, line: repo.ProcessingLine, permissions: Awaited<ReturnType<typeof consumableAccountRights>>) {
  const result = processingResponseLine(req, line, permissions.receive);
  if (!permissions.receive && permissions.treatmentReturn && line.subcontract?.supplierMaterial && !line.subcontract.linked)
    return { ...result, allowedActions: ["subcontract-supplier-control"] };
  if (!permissions.receive && permissions.treatmentReturn && line.receiptStatus === "OPEN" && line.subcontract?.options.length && !line.subcontract.linked)
    return { ...result, allowedActions: ["subcontract-origins"] };
  return result;
}
export const listProcessing = asyncHandler(async (req, res) => {
  const permissions = await requireTreatmentReturnAccess(req);
  const result = await repo.listProcessingLines(
    schema.processingQuerySchema.parse(req.query),
    !permissions.documents,
  );
  res.vary("Accept");
  res.json({
    ...result,
    items: result.items.map(line => treatmentResponseLine(req, line, permissions)),
    permissions,
  });
});
export const getProcessing = asyncHandler(async (req, res) => {
  const permissions = await requireTreatmentReturnAccess(req);
  const line = await repo.getProcessingLine(...ids(req));
  if (!permissions.documents && !line.subcontract?.linked && !line.subcontract?.options.length && !line.subcontract?.supplierMaterial)
    throw new HttpError(404, "RECEIPT_LINE_NOT_FOUND", "Ligne de retour de traitement introuvable.");
  res.vary("Accept");
  res.json({
    ...treatmentResponseLine(req, line, permissions),
    permissions,
  });
});
export const operatorControl = asyncHandler(async (req, res) => {
  if (req.terminal) throw new HttpError(403, "TERMINAL_KIND_FORBIDDEN", "Ouvrez CERP pour confirmer le contrôle de cette matière.");
  await requireReceiptProcessingAccess(req, true);
  const params = receiptLineParams.safeParse(req.params);
  if (!params.success) throw new HttpError(400, "RECEIPT_LINE_INVALID", "La réception ou sa ligne est invalide.");
  const body = schema.operatorControlSchema.safeParse(req.body);
  if (!body.success) throw new HttpError(422, "RECEIPT_OPERATOR_CONTROL_INVALID", "Vérifiez et confirmez chaque mesure requise avant d’enregistrer le contrôle.");
  res.json(await withReceiptBarLabels(applied =>
    recordReceiptOperatorControl(params.data.id, params.data.lineId, body.data, buildAuditContext(req), applied)
  ));
});
function returnControlIds(req: Request) {
  if (req.terminal) throw new HttpError(403, "TERMINAL_KIND_FORBIDDEN", "Ouvrez CERP pour vérifier le retour de traitement.");
  const params = receiptLineParams.safeParse(req.params);
  if (!params.success) throw new HttpError(400, "RECEIPT_LINE_INVALID", "La réception ou sa ligne est invalide.");
  return [params.data.id, params.data.lineId] as const;
}
export const getReturnControl = asyncHandler(async (req, res) => {
  const scope = returnControlIds(req);
  const rights = await requireTreatmentReturnAccess(req);
  res.json(await readReceiptReturnControl(...scope, rights.treatmentReturn, !rights.documents, roleHasStrictCommandeFournisseurCapability(req.user?.role,"close")));
});
const returnLabelScope = z.object({
  ofId: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).refine(n => n <= 2147483647),
  lotId: z.string().guid(),
}).strict();

export const getReturnPrintReference = asyncHandler(async (req, res) => {
  const [receptionId, lineId] = returnControlIds(req);
  // A read-only Quality profile can inspect the return but cannot dispatch labels.
  await requireTreatmentReturnAccess(req, true);
  const scope = returnLabelScope.safeParse(req.query);
  const movement = z.string().guid().safeParse(req.params.movementId);
  if (!scope.success || !movement.success)
    throw new HttpError(400, "SUBCONTRACT_LABEL_SCOPE_INVALID", "Vérifiez la réception, l’OF, le lot et le mouvement.");
  res.setHeader("Cache-Control", "private, no-store");
  res.json(await readReturnPrintReference({
    receptionId, lineId, ofId:scope.data.ofId, lotId:scope.data.lotId.toLowerCase(), movementId:movement.data.toLowerCase(),
  }));
});

export const postReturnControl = asyncHandler(async (req, res) => {
  const scope = returnControlIds(req);
  await requireTreatmentReturnAccess(req, true);
  const audit = buildAuditContext(req);
  const actor = {...audit,role:audit.user_role??null,request_id:req.header("x-request-id")??null};
  if (req.body?.materialProvider==="SUPPLIER") {
    const body = schema.supplierSubcontractReturnControlSchema.safeParse(req.body);
    if (!body.success) throw new HttpError(422,"SUBCONTRACT_RETURN_INPUT_INVALID",
      "Confirmez l’aspect, la quantité reçue, les justificatifs et les mesures demandées.");
    res.json(await recordSupplierSubcontractControl(...scope,body.data,actor));
    return;
  }
  const body = schema.subcontractReturnControlSchema.safeParse(req.body);
  if (!body.success) throw new HttpError(422, "SUBCONTRACT_RETURN_INPUT_INVALID", "Vérifiez l’aspect et les mesures renseignées.");
  res.json(await recordReceiptReturnControl(...scope,body.data,actor));
});
export const downloadReturnControlDocument = asyncHandler(async (req, res) => {
  const scope = returnControlIds(req);
  await requireTreatmentReturnAccess(req);
  const params = z.object({ issueId: z.string().guid(), documentId: z.string().guid() }).safeParse(req.params);
  if (!params.success) throw new HttpError(400, "SUBCONTRACT_RETURN_SCAN_INVALID", "La fiche demandée est invalide.");
  const doc = await readReceiptReturnDocument(...scope, params.data.issueId, params.data.documentId);
  const audit = buildAuditContext(req);
  await repoInsertAuditLog({ ...audit, body: { event_type: "ACTION", action: "receptions.subcontract-autocontrol.download",
    entity_type: "reception_fournisseur_ligne", entity_id: scope[1], details: params.data } });
  const ext = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" }[doc.mimeType];
  res.set({ "Content-Type": doc.mimeType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Content-Disposition": 'inline; filename="fiche-autocontrole.' + ext + '"' }).send(doc.bytes);
});
export const packProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  res.json(
    await repo.packReceipt(
      ...ids(req),
      schema.packReceiptSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
export const stockProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  const body = schema.stockProcessingSchema.parse(req.body);
  const [receptionId, lineId] = ids(req);
  const posting = await repoCreateStockReceipt(
    receptionId,
    lineId,
    {
      qty: body.quantity,
      dst_magasin_id: body.magasinId,
      dst_emplacement_id: body.emplacementId,
      expected_processing_version: body.expectedVersion,
      ...(body.materialBars ? { material_bars: body.materialBars } : {}),
    },
    buildAuditContext(req),
    body.idempotencyKey,
  );
  if (!posting) throw new HttpError(404, "RECEIPT_LINE_NOT_FOUND", "Ligne de réception introuvable.");
  res.json({
    ...await repo.getProcessingLine(receptionId, lineId),
    stockMovementId: posting.stock_movement_id,
    stockMovementNo: posting.movement_no,
    idempotent_replay: posting.idempotent_replay,
    ...(posting.materialBarLabels ? { materialBarLabels: posting.materialBarLabels } : {}),
  });
});
export const toolStockProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  res.json(
    await stockToolReceipt(
      ...ids(req),
      schema.toolStockProcessingSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
export const subcontractProcessing = asyncHandler(async (req, res) => {
  await requireTreatmentReturnAccess(req, true);
  await bindReceiptSubcontract(
    ...ids(req),
    schema.subcontractProcessingSchema.parse(req.body),
    buildAuditContext(req),
  );
  res.json(await repo.getProcessingLine(...ids(req)));
});
export const mapProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  res.json(
    await repo.configureStockArticle(
      ...ids(req),
      schema.mapReceiptArticleSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
export const reconcileProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  res.json(
    await repo.reconcileProcessing(
      ...ids(req),
      schema.reconcileReceiptSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
export const voidProcessing = asyncHandler(async (req, res) => {
  await requireReceiptProcessingAccess(req, true);
  res.json(
    await repo.voidPackaging(
      ...ids(req),
      schema.voidPackagingSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
