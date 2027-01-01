import {z} from "zod"

const positive = z.number().int().positive().safe()
const labels = z.array(z.object({
  lane: z.enum(["DELIVERY", "FREE", "ASSEMBLY"]).nullable(),
  pieces: positive,
  copies: positive.max(250),
  affaire_id: positive.optional(),
})).nonempty()

// A single bag is printed without a suffix. Only expand the requested
// position, even on an order with hundreds of copies.
export function receiptBagAt(batches: unknown, quantity: number, position: number) {
  const parsed = labels.safeParse(batches)
  if (!parsed.success || !Number.isSafeInteger(position) || position < 1) return null
  let count = 0
  let total = 0
  let selected = null
  for (const batch of parsed.data) {
    count += batch.copies
    total += batch.copies * batch.pieces
    if (!selected && position <= count) selected = batch
  }
  return count > 1 && Number.isSafeInteger(total) && total === quantity ? selected : null
}
