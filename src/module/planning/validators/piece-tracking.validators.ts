import { z } from "zod";

const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const pieceSearchSchema = z.object({
  q: z.string().trim().min(2).max(100).refine(v => !v.includes("\0")),
  page: z.coerce.number().int().min(1).max(5000).default(1),
}).strict();
export const pieceSelectionSchema = z.object({ lineId: id, ofId: id.optional() }).strict();
export type PieceSearch = z.infer<typeof pieceSearchSchema>;
export type PieceSelection = z.infer<typeof pieceSelectionSchema>;
