import { HttpError } from "../../../utils/httpError"

export type BlankRun = "SHARED_CYCLE" | "SEPARATE_RUNS"

export type SharedBlank = {
  source_cut: string
  source_rule: Record<string, unknown>
  source_operation: string
  source_type: string
  source_program: string | null
  source_phase: number
  base_reference: string
  additional_reference: string
  blanks: number
  base_per_blank: number
  additional_per_blank: number
}

export type BlankOrigin = {
  group_id: string
  base_of_id: number
  base_number: string
  mode: BlankRun
  shared_blank: SharedBlank
}

/** Use whole, repeatable cycles. Never silently round an incomplete pair
 * or convert a possible output into a stock receipt. */
export function sharedBlankYield(base: number, additional: number, perBlank: number) {
  if (![base, additional, perBlank].every(n => Number.isSafeInteger(n) && n > 0) || base % perBlank !== 0) {
    throw new HttpError(422, "SHARED_BLANK_INCOMPLETE_SOURCE",
      "La quantité du premier OF doit correspondre à un nombre entier de bruts. Vérifiez le rendement de découpe.")
  }
  const blanks = base / perBlank
  if (additional % blanks !== 0) {
    throw new HttpError(422, "SHARED_BLANK_INCOMPLETE_OUTPUT",
      `Le second OF ne se répartit pas sur ${blanks} bruts entiers. Vérifiez ses quantités ou séparez le solde.`)
  }
  return { blanks, base_per_blank: perBlank, additional_per_blank: additional / blanks }
}

export function sharedCapacity(rule: Pick<SharedBlank, "blanks" | "additional_per_blank">, good: number, released: number) {
  const valid = [good, released, rule.blanks, rule.additional_per_blank].every(n => Number.isSafeInteger(n) && n >= 0)
  if (!valid) return 0
  return Math.min(rule.blanks, good, released) * rule.additional_per_blank
}

/** Each declaration includes scrap. A rejected A never creates an extra B.
 * The two counters can only advance together by complete physical cycles. */
export function assertCommonCycles(rule: Pick<SharedBlank,"blanks" | "base_per_blank" | "additional_per_blank">, first: number, second: number) {
  const a = first / rule.base_per_blank
  const b = second / rule.additional_per_blank
  if (!Number.isSafeInteger(a) || a < 0 || a !== b || a > rule.blanks)
    throw new HttpError(422, "SHARED_BLANK_UNBALANCED",
      `Pour chaque brut, comptez ${rule.base_per_blank} pièces de la première référence et ${rule.additional_per_blank} de la seconde, rebuts compris.`)
  return a
}

type CutProgress = { source_done: boolean; source_good: number; released: number }

/** A short cut can be final only after the cut has closed and all good blanks
 * have left it. Missing material in an open cut is never final output. */
export function commonCycleTarget(blanks: number, cut: CutProgress | null) {
  return cut?.source_done && Number.isSafeInteger(cut.source_good) && cut.source_good > 0 &&
    Number.isSafeInteger(cut.released) && cut.released >= cut.source_good
    ? Math.min(blanks, cut.source_good) : blanks
}

export function assertCommonClosure(blanks: number, cycles: number, cut: CutProgress | null) {
  if (cycles !== commonCycleTarget(blanks, cut)) {
    throw new HttpError(409, "SHARED_BLANK_UNFINISHED",
      "Il reste des bruts à traiter. Déclarez le partiel et vérifiez les transferts de la découpe.")
  }
}
