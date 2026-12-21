import { z } from "zod"
const base=z.object({fingerprint:z.string().length(64)})
const id=z.string().regex(/^[1-9]\d{0,17}$/)
export const decision=z.discriminatedUnion("action",[
  base.extend({action:z.literal("review"),lines:z.record(id,z.enum(["keep","switch","hold"])),jobs:z.record(id,z.enum(["continue","pause","restart","stop"]))}),
  base.extend({action:z.literal("revoke"),id:z.string().uuid(),revision:z.number().int().positive()}),
  base.extend({action:z.literal("agree"),id:z.string().uuid().optional(),revision:z.number().int().positive().optional(),
    date:z.string().date().refine(value=>value<=new Date().toISOString().slice(0,10)),note:z.string().trim().min(1).max(2000),
    proof:z.string().uuid().nullable(),ceiling:z.number().positive().nullable(),orders:z.record(id,z.number().positive().nullable()),included:z.array(id)})
])
export type Review=z.infer<typeof decision>
