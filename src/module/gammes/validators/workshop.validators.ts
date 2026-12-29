import { z } from "zod"
import { timeOriginSchema } from "../domain/operation-time-origin"
import { packagingPolicySchema } from "../../stock/domain/finished-packaging"

const minutes = z.number().finite().min(0).max(100_000)
export const workshopPreview = z.object({
  source_revision: z.string().max(120).optional(),
  temps_preparation_minutes: minutes,
  temps_unitaire_minutes: minutes,
  consignes: z.string().trim().max(4000).nullable(),
  numero_programme: z.string().trim().max(60).nullable(),
  origine_temps: timeOriginSchema.nullish(),
  programmes_complementaires: z.array(z.string().trim().min(1).max(60)).max(19).optional(),
  packaging_policy: packagingPolicySchema.optional(),
}).strict()
export const workshopApply = workshopPreview.extend({
  expected_version:z.string().regex(/^[0-9a-f]{64}$/),
  operation_ids:z.array(z.string().uuid()).max(250).refine(ids=>new Set(ids).size===ids.length,"Phase en double"),
  reason:z.string().trim().min(3).max(1000),
}).strict()
export type WorkshopInput = z.infer<typeof workshopPreview>
export type WorkshopDecision = z.infer<typeof workshopApply>
