import { HttpError } from "../../../utils/httpError"
import type { PackagingPolicy } from "../../stock/domain/finished-packaging"
import type { StockLane } from "../../stock/domain/stock-lanes"

export type PackagingTarget = { quantity: number; lane: StockLane; affaire_id?: number }
export type LabelBatch = { pieces: number; copies: number; lane: StockLane | null; affaire_id?: number }

function invalid(message: string): never {
  throw new HttpError(409, "OF_RECEIPT_PACKAGING_CONFLICT", message)
}

/** The driver accepts at most 250 copies per call. Keep equal bags compact,
 * even for single-piece packaging. Never round up the final bag. */
function automatic(policy: PackagingPolicy, target: PackagingTarget) {
  const batches: LabelBatch[] = []
  const { quantity, ...identity } = target
  if (!Number.isSafeInteger(quantity) || quantity <= 0) invalid("Vérifiez la quantité entière de chaque piste.")
  const size = policy.mode === "GLOBAL" ? quantity : policy.mode === "UNIT" ? 1 : policy.lotSize
  if (!Number.isSafeInteger(size) || size <= 0) invalid("Corrigez la quantité par lot de la pièce.")
  const count = Math.floor(quantity / size)
  if (count > 1_000_000) invalid("Fractionnez cette réception pour limiter le nombre d’étiquettes.")
  for (let i=0; i<count; i+=250) batches.push({ ...identity, pieces: size, copies: Math.min(250,count-i) })
  if (quantity % size) batches.push({ ...identity, pieces: quantity % size, copies: 1 })
  return batches
}

function key(entry: { lane: StockLane | null; affaire_id?: number }) {
  return [entry.lane ?? "FREE", entry.affaire_id ?? "-"].join("/")
}

/** Validate the physical routing after the reservation ledger is locked.
 * Manual bags replace only their own lane/affair. The remainder is automatic. */
export function receiptLabelBatches(policy: PackagingPolicy, targets: PackagingTarget[], manual: LabelBatch[] = []): LabelBatch[] {
  const byKey = new Map<string, PackagingTarget>()
  for (const target of targets) {
    const current = byKey.get(key(target))
    byKey.set(key(target), { ...target, quantity: target.quantity + (current?.quantity ?? 0) })
  }
  const bags = new Map<string,LabelBatch[]>()
  for (const item of manual) {
    const lane = item.lane ?? (byKey.size===1 ? targets[0].lane : null)
    if (!lane) invalid("Choisissez la piste de chaque sachet.")
    const options = [...byKey.values()].filter(target => target.lane === lane)
    const affair = item.affaire_id ?? (options.length === 1 ? options[0].affaire_id : undefined)
    const entry = { ...item, lane, ...(affair ? {affaire_id: affair} : {}) }
    const id = key(entry)
    if (!byKey.has(id)) invalid("La piste ou l’affaire a changé. Vérifiez la répartition des sachets.")
    if (!Number.isInteger(item.pieces) || item.pieces < 1 || !Number.isInteger(item.copies) || item.copies < 1 || item.copies > 250)
      invalid("Vérifiez la quantité et le nombre de sachets.")
    if (policy.mode==="UNIT" && item.pieces!==1) invalid("Le lot unitaire exige une étiquette par pièce.")
    const grouped = bags.get(id) ?? []
    grouped.push(entry)
    bags.set(id,grouped)
  }
  return [...byKey.values()].flatMap(target => {
    const defaults = automatic(policy,target)
    const entries = bags.get(key(target))
    if (!entries) return defaults
    if (entries.reduce((total,row) => total + row.pieces * row.copies,0) !== target.quantity)
      invalid("La quantité des sachets doit correspondre à la quantité réellement orientée vers la piste et l’affaire.")
    if (target.lane === "FREE") {
      const counts = (rows: LabelBatch[]) => {
        const sizes = new Map<number,number>()
        for (const row of rows) sizes.set(row.pieces, (sizes.get(row.pieces) ?? 0) + row.copies)
        return JSON.stringify([...sizes].sort(([a],[b]) => a-b))
      }
      if (counts(entries) !== counts(defaults)) invalid("Le stock libre suit la quantité par lot de la fiche pièce.")
      return defaults
    }
    return entries
  })
}
