import { z } from 'zod';
import { asyncHandler } from '../../../utils/asyncHandler';
import { buildAuditContext } from './planning.controller';
import { readOfCuttingSurplus } from '../repository/cutting-surplus.repository';
import { createCuttingSurplusSimulation } from '../services/planning-central.service';

const identity = z.object({ id: z.coerce.number().int().positive() });
const proof = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const getCuttingSurplus = asyncHandler(async (req, res) => {
  const { id } = identity.parse(req.params);
  res.setHeader('Cache-Control', 'no-store');
  res.json(await readOfCuttingSurplus(id));
});

export const previewCuttingSurplus = asyncHandler(async (req, res) => {
  const { id } = identity.parse(req.params);
  const { token } = proof.parse(req.body);
  const value = req.headers['idempotency-key'];
  const key = typeof value === 'string' ? value : '';
  res.status(201).json(await createCuttingSurplusSimulation(id, token, buildAuditContext(req), key));
});
