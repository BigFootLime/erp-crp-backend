import { z } from 'zod';
export const productionLossIdentity = z.object({ id: z.coerce.number().int().positive() });
export const productionLossCommand = z.object({ basis: z.enum(['AFFAIRES','BLANKS']).optional(), allocationId: z.number().int().positive().optional(), targetOfId: z.number().int().positive().optional(), operationId: z.string().guid(), quantity: z.number().int().positive().max(1e9),
    expectedVersion: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: z.string().guid(), reason: z.string().trim().min(10).max(2000) }).strict().refine(body => body.basis === 'AFFAIRES' || (!body.allocationId && !body.targetOfId), {message: 'Une affaire est nécessaire pour réaffecter un reliquat.'});
export type ProductionLossCommand = z.infer<typeof productionLossCommand>;
