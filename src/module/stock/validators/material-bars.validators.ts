import { z } from 'zod';

export const barReturnLookup = z.object({ code: z.string().trim().min(1).max(120) }).strict();
const queryId = z.string().regex(/^[1-9]\d{0,14}$/).transform(Number);
const barReturnSnapshot = barReturnLookup.extend({
  barId: z.string().guid(), batchId: z.string().guid(), expectedVersion: queryId,
});
export const barReturnPdfQuery = barReturnSnapshot.extend({ labelId: z.string().guid() });
export const barReturnPlaceQuery = barReturnSnapshot.extend({
  locationCode: z.string().trim().min(1).max(120), locationId: queryId.optional(),
});
export type BarReturnSnapshot = z.infer<typeof barReturnSnapshot>;
export type BarReturnPdfQuery = z.infer<typeof barReturnPdfQuery>;
export type BarReturnPlaceQuery = z.infer<typeof barReturnPlaceQuery>;

export const barReturnCommand = barReturnLookup.extend({
  barId: z.string().guid(),
  expectedVersion: z.number().int().positive(),
  batchId: z.string().guid(),
  measuredMm: z.number().finite().positive().max(1e9).multipleOf(0.001),
  destinationId: z.number().int().positive().safe(),
  idempotencyKey: z.string().guid(),
});
export type BarReturnCommand = z.infer<typeof barReturnCommand>;

export const barIsolationLot = z.object({ id: z.string().guid() }).strict();
export const barIsolationCommand = z.object({
  action: z.enum(['ISOLATE', 'RESTORE']),
  barId: z.string().guid(),
  batchId: z.string().guid(),
  sourceId: z.number().int().positive().safe(),
  destinationId: z.number().int().positive().safe(),
  expectedVersion: z.number().int().positive(),
  expectedLotVersion: z.string().min(1).max(64),
  release: z.object({ id: z.string().guid(), version: z.number().int().positive() }).strict().optional(),
  reason: z.string().trim().min(3).max(450),
  idempotencyKey: z.string().guid(),
}).strict();
export type BarIsolationCommand = z.infer<typeof barIsolationCommand>;
export const barHoldCommand = barIsolationCommand.omit({ destinationId: true }).extend({
  action: z.enum(['HOLD', 'RELEASE']),
}).strict();
export type BarHoldCommand = z.infer<typeof barHoldCommand>;

const mm = z.number().finite().nonnegative().max(1e9).multipleOf(.001);
export const receivedMaterialBarsSchema = z.array(z.object({ lengthMm: mm.positive(), count: z.number().int().positive().max(1000) }).strict())
  .min(1).max(1000).refine(groups => groups.reduce((n, group) => n + group.count, 0) <= 1000, '1 000 barres maximum par entrée.');
export const materialBarBatchParams = z.object({ batchId: z.string().guid() }).strict();
export const materialBarInventoryCommand = z.object({
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: z.string().guid(),
  reason: z.string().trim().min(3).max(500),
  bars: z.array(z.object({
    id: z.string().guid(),
    lengthMm: mm.positive(),
    depreciatedMm: mm.optional(),
    allocations: z.array(z.object({ reservationId: z.string().guid(), quantityMm: mm.positive() }).strict()).max(500),
  }).strict()).max(1000),
}).strict().superRefine((body, ctx) => {
  if (new Set(body.bars.map(bar => bar.id)).size !== body.bars.length)
    ctx.addIssue({ code: 'custom', path: ['bars'], message: 'Une barre ne peut figurer qu’une fois.' });
  body.bars.forEach((bar, index) => {
    if (new Set(bar.allocations.map(a => a.reservationId)).size !== bar.allocations.length)
      ctx.addIssue({ code: 'custom', path: ['bars', index, 'allocations'], message: 'Une réservation ne peut figurer qu’une fois par barre.' });
  });
});
export type MaterialBarInventoryCommand = z.infer<typeof materialBarInventoryCommand>;
