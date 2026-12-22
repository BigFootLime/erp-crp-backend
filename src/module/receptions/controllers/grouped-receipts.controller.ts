import { consumableAccountRights } from '../../stock/domain/consumable-access';
import { z } from 'zod';
import type { Request } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { HttpError } from '../../../utils/httpError';
import { buildAuditContext } from '../../production/controllers/production.controller';
import { roleHasStockCapability } from '../../stock/domain/stock-rbac';
import { expectedReceiptsQuerySchema,prepareGroupedReceiptSchema,confirmGroupedReceiptSchema } from '../validators/grouped-receipts.validators';
import { getExpectedReceiptLines } from '../repository/expected-receipts.repository';
import { prepareGroupedReceipt,confirmGroupedReceipt } from '../repository/grouped-receipts.repository';
import { withReceiptBarLabels } from '../domain/receipt-bar-labels';
const permissions=consumableAccountRights;
async function assertReceive(req:Request){
  const access = await permissions(req);
  if (!access.receive && !access.treatmentReturn) throw new HttpError(403,'RECEIPT_CONFIRMATION_FORBIDDEN','Les droits de réception sont nécessaires.');
  return !access.receive;
}
export const expectedReceiptLines=asyncHandler(async(req,res)=>{
  const access=await permissions(req),treatmentsOnly=!access.documents;
  if (!access.treatmentReturn && !roleHasStockCapability(req.user?.role,'read'))
    throw new HttpError(403,'RECEIPT_READ_FORBIDDEN','Les droits de consultation des réceptions sont nécessaires.');
  const result=await getExpectedReceiptLines(expectedReceiptsQuerySchema.parse(req.query),treatmentsOnly);
  res.json({...result,permissions:{...access,treatmentsOnly,...(treatmentsOnly ? {receive:access.treatmentReturn,documents:access.treatmentReturn} : {})},items:result.items.map(l=>({...l,price:access.prices?l.price:null}))});
});
export const stageGroupedReceipt=asyncHandler(async(req,res)=>{const treatmentsOnly=await assertReceive(req);res.status(201).json(await prepareGroupedReceipt(prepareGroupedReceiptSchema.parse(req.body),buildAuditContext(req),treatmentsOnly));});
export const validateGroupedReceipt=asyncHandler(async(req,res)=>{
  const treatmentsOnly=await assertReceive(req);
  const { overReceipt } = await permissions(req);
  res.json(await withReceiptBarLabels(applied =>
    confirmGroupedReceipt(z.string().guid().parse(req.params.id),confirmGroupedReceiptSchema.parse(req.body),buildAuditContext(req),treatmentsOnly,applied,overReceipt)
  ));
});
