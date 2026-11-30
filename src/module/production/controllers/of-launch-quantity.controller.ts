import { cutPlanSchema } from '../domain/of-cut-plan';
import { materialRights } from './of-material.controller';
import { z } from 'zod';
import { asyncHandler } from '../../../utils/asyncHandler';
import { HttpError } from '../../../utils/httpError';
import { buildAuditContext } from './production.controller';
import { readOfLaunchQuantity } from '../repository/of-launch-quantity.repository';
import { repoUpdateOrdreFabrication } from '../repository/production.repository';

const params = z.object({ id: z.coerce.number().int().positive() });
const quantity = z.number().int().min(1).max(1_000_000);
const patch = z.object({
  quantite_lancee: quantity.optional(),
  cutPlan: cutPlanSchema.optional(),
  expected_updated_at: z.string().datetime(),
}).strict();

export const previewOfLaunchQuantity = asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const query = z.object({
    quantity: z.coerce.number().pipe(quantity).optional(), summary: z.literal('1').optional(),
  }).parse(req.query);
  res.setHeader('Cache-Control', 'no-store');
  const data = await readOfLaunchQuantity(id, query.quantity, query.summary === '1');
  const { canConfirm, canPurchase } = materialRights(req);
  res.json({...data, canReserve:canConfirm, canPurchase});
});

export const previewMaterialCutPlan = asyncHandler(async (req,res) => {
  const {id}=params.parse(req.params);
  const {canConfirm,canPurchase}=materialRights(req);
  const data=await readOfLaunchQuantity(id,undefined,false,true);
  res.setHeader('Cache-Control','no-store');
  res.json({...data,canReserve:canConfirm,canPurchase});
});

const update = (materialOnly:boolean) => asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const {cutPlan,...values} = patch.parse(req.body);
  if (materialOnly && (!cutPlan || values.quantite_lancee!==undefined)) throw new HttpError(422,'CUT_PLAN_REQUIRED','Cette action porte uniquement sur la matière.');
  if (!cutPlan && values.quantite_lancee === undefined) throw new HttpError(422,'QUANTITY_REQUIRED','Indiquez une quantité.');
  const rights = materialRights(req);
  if (cutPlan?.lines.some(line=>line.bars.length) && !rights.canConfirm)
    throw new HttpError(403,'MATERIAL_RESERVE_FORBIDDEN','Le droit de réservation du stock est nécessaire.');
  if (cutPlan?.lines.some(line=>line.purchaseBars>0) && !rights.canPurchase)
    throw new HttpError(403,'MATERIAL_PURCHASE_FORBIDDEN','Le droit de préparation des achats est nécessaire.');
  const updated = await repoUpdateOrdreFabrication({
    id, patch: values, cutPlan, audit: buildAuditContext(req), quantityOnly: true,
  });
  if (!updated) throw new HttpError(404, 'OF_NOT_FOUND', 'OF introuvable.');
  res.json({ id });
});

export const updateMaterialCutPlan=update(true);
export const updateOfLaunchQuantity=update(false);
