import { z } from 'zod';
import { asyncHandler } from '../../../utils/asyncHandler';
import { HttpError } from '../../../utils/httpError';
import { buildAuditContext } from './production.controller';
import { readOfLaunchQuantity } from '../repository/of-launch-quantity.repository';
import { repoUpdateOrdreFabrication } from '../repository/production.repository';

const params = z.object({ id: z.coerce.number().int().positive() });
const quantity = z.number().int().min(1).max(1_000_000);
const patch = z.object({
  quantite_lancee: quantity,
  expected_updated_at: z.string().datetime(),
}).strict();

export const previewOfLaunchQuantity = asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const query = z.object({
    quantity: z.coerce.number().pipe(quantity).optional(), summary: z.literal('1').optional(),
  }).parse(req.query);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await readOfLaunchQuantity(id, query.quantity, query.summary === '1'));
});

export const updateOfLaunchQuantity = asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const updated = await repoUpdateOrdreFabrication({
    id, patch: patch.parse(req.body), audit: buildAuditContext(req), quantityOnly: true,
  });
  if (!updated) throw new HttpError(404, 'OF_NOT_FOUND', 'OF introuvable.');
  res.json({ id });
});
