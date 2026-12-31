import { assertPackagePrinterAccess } from '../../identification/identification.service';
import { asyncHandler } from '../../../utils/asyncHandler';
import { roleHasStockCapability } from '../domain/stock-rbac';
import { requestHasGrantedAccountModuleAccess } from '../../access-control/context/account-module-access.context';
import { historicalPackagingQuery, packagingLotIdentity, packagingPrintIdentity, packagingCommand, packagingPrintCommand, packagingIntentCommand, packagingReceiptCommand } from '../validators/finished-packaging.validators';
import { readHistoricalPackagingProposal, readFinishedPackaging, createFinishedPackaging, recordPackagingPrint, recordBrotherReceipt, voidFinishedPackaging, finishedPackagingLabels } from '../services/finished-packaging.service';
export const getHistoricalPackagingProposal = asyncHandler(async (req, res) => {
  const { article_id, quantity } = historicalPackagingQuery.parse(req.query);
  res.setHeader("Cache-Control", "private, no-store");
  res.json(await readHistoricalPackagingProposal(article_id, quantity));
});
export const getFinishedPackaging = asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ ...await readFinishedPackaging(packagingLotIdentity.parse(req.params).id),
    canPrepare: requestHasGrantedAccountModuleAccess(req) || roleHasStockCapability(req.user?.role, 'documents_manage') });
});
export const postFinishedPackaging = asyncHandler(async (req, res) => res.status(201).json(await createFinishedPackaging(packagingLotIdentity.parse(req.params).id, packagingCommand.parse(req.body), req.user!.id)));
export const postPackagingPrint = asyncHandler(async (req, res) => {
  const { id, packagingId } = packagingPrintIdentity.parse(req.params);
  const body = packagingIntentCommand.parse(req.body);
  if (body.brother) await assertPackagePrinterAccess({
    user_id:req.user!.id, role:typeof req.user?.role === "string" ? req.user.role : null,
    request_id:req.requestId ?? null, correlation_id:req.correlationId ?? null,
  });
  res.status(201).json(await recordPackagingPrint(id, packagingId, body.idempotencyKey, body.reason, req.user!.id, body.brother));
});
export const postPackagingReceipt = asyncHandler(async (req, res) => {
  const { id, packagingId } = packagingPrintIdentity.parse(req.params);
  const input = packagingReceiptCommand.parse(req.body);
  await assertPackagePrinterAccess({
    user_id:req.user!.id, role:typeof req.user?.role === "string" ? req.user.role : null,
    request_id:req.requestId ?? null, correlation_id:req.correlationId ?? null,
  });
  res.json(await recordBrotherReceipt(id, packagingId, input.idempotencyKey, input.acknowledged, req.user!.id));
});
export const getPackagingLabels = asyncHandler(async (req, res) => { const { id, packagingId } = packagingPrintIdentity.parse(req.params), buffer = await finishedPackagingLabels(id, packagingId); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `inline; filename="etiquettes-${packagingId}.pdf"`); res.send(buffer); });
export const postPackagingVoid = asyncHandler(async (req, res) => { const { id, packagingId } = packagingPrintIdentity.parse(req.params), body = packagingPrintCommand.parse(req.body); res.status(201).json(await voidFinishedPackaging(id, packagingId, body.idempotencyKey, body.reason, req.user!.id)); });
