import { z } from 'zod';
import { packagingPolicySchema } from '../domain/finished-packaging';
export const historicalPackagingQuery = z.object({
  article_id: z.string().guid(),
  quantity: z.string().regex(/^[1-9][0-9]{0,14}$/).transform(Number),
}).strict();
export const packagingLotIdentity = z.object({ id: z.string().guid() });
export const packagingPrintIdentity = packagingLotIdentity.extend({ packagingId: z.string().guid() });
export const packagingCommand = z.object({ idempotencyKey: z.string().guid(), quantity: z.number().int().positive(), reason: z.string().trim().min(10).max(1000), legacyPolicy: packagingPolicySchema.optional() }).strict();
export const packagingPrintCommand = z.object({ idempotencyKey: z.string().guid(), reason: z.string().trim().min(10).max(1000) }).strict();
export const packagingBrotherTarget = z.object({
  model: z.enum(['BROTHER', 'QL-800', 'QL-580N', 'QL-810W', 'QL-820NWB']),
  firstPackage: z.number().int().min(1).max(1000),
}).strict();
export const packagingIntentCommand = packagingPrintCommand.extend({ brother: packagingBrotherTarget.optional() });
export const packagingReceiptCommand = z.object({
  idempotencyKey: z.string().guid(), acknowledged: z.number().int().min(0).max(1000),
}).strict();
export type PackagingBrotherTarget = z.infer<typeof packagingBrotherTarget>;
export type PackagingCommand = z.infer<typeof packagingCommand>;
