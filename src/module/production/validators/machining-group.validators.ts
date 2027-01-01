import { z } from "zod";

export const machiningGroupPairSchema = z.object({
  base_of_id: z.number().int().positive(),
  additional_of_id: z.number().int().positive(),
  mode: z.enum(["SIMPLE","SERIES","SHARED_CYCLE"]).optional(),
}).strict();

export const createMachiningGroupSchema = machiningGroupPairSchema.extend({
  expected_version: z.string().regex(/^[0-9a-f]{64}$/),
  idempotency_key: z.string().uuid(),
});

export type MachiningGroupPair = z.infer<typeof machiningGroupPairSchema>;
export type CreateMachiningGroup = z.infer<typeof createMachiningGroupSchema>;
