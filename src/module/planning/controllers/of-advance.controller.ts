import type { RequestHandler } from 'express';
import { z } from 'zod';
import pool from '../../../config/database';
import { asyncHandler } from '../../../utils/asyncHandler';
import { buildAuditContext } from './planning.controller';
import { assertCentralActivation, previewOfAdvance } from '../services/planning-central.service';
import { readCentralSettings } from '../repository/planning-central.repository';
import { listOfAdvances } from '../repository/of-advance.repository';

const ofId = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
export const advanceFilters = z.object({
  ofId: ofId.optional(), search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine(input => !input.ofId || (!input.search && input.page === 1), 'Sélectionnez un seul OF.');
export const advancePreviewBody = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/), revision: z.string().regex(/^\d+$/),
}).strict();

export const centralOfAdvances: RequestHandler = asyncHandler(async (req, res) => {
  const scope = advanceFilters.parse(req.query);
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const settings = await readCentralSettings(tx);
    assertCentralActivation(settings.activation, 'SIMULATE');
    const result = await listOfAdvances(tx, scope);
    await tx.query('COMMIT');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ revision: settings.revision, ...result });
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally { tx.release(); }
});

export const centralPreviewOfAdvance: RequestHandler = asyncHandler(async (req, res) => {
  const input = { ofId: ofId.parse(req.params.ofId), ...advancePreviewBody.parse(req.body) };
  const key = req.headers['idempotency-key'];
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json(await previewOfAdvance(input, buildAuditContext(req), typeof key === 'string' ? key : ''));
});
