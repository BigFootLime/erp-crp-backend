// An existing snapshot without a consumption counter may only prove a first departure.
export function isCurrentLotScan(snapshot: Record<string, unknown>, consumed: number): boolean {
  const atScan = snapshot.qty_consumed_at_scan ?? 0
  return typeof atScan === "number" && Number.isFinite(atScan) && atScan >= 0 && atScan === Number(consumed)
}

export function isVerifiedCartAllocation(row: {
  reservation_id: string | null
  article_id: string
  lot_id: string | null
  quantite: number
  verified_at?: string | null
  verification_snapshot?: unknown
  reservation_consumed?: number | null
}): boolean {
  const raw = row.verification_snapshot
  if (!row.verified_at || !row.reservation_id || !row.lot_id || !raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const proof = raw as Record<string, unknown>
  return proof.reservation_id === row.reservation_id && proof.article_id === row.article_id && proof.lot_id === row.lot_id
    && row.reservation_consumed != null && isCurrentLotScan(proof, row.reservation_consumed)
    && typeof proof.verified_qty === "number" && Number.isFinite(proof.verified_qty)
    && row.quantite > 0 && proof.verified_qty + 1e-9 >= row.quantite
}

// Une lecture couvre les parts du même lot sélectionnées en une seule fois.
// Séparer ces parts, changer le lot ou modifier la quantité exige une nouvelle lecture.
export type VerifiedDepartureRow = {
  reservation_id: string
  lot_id: string
  article_id: string
  qty_consumed: number
  verification_snapshot: unknown
  verified_at: string | null
  verified_by: number | null
}

export function departureMatchesScan(row: VerifiedDepartureRow, sameLot: VerifiedDepartureRow[], qty: number): boolean {
  const snapshot = row.verification_snapshot
  if (!row.verified_by || !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false
  const proof = snapshot as Record<string, unknown>
  if (!isVerifiedCartAllocation({ ...row, quantite: qty, reservation_consumed: row.qty_consumed })
      || typeof proof.verified_qty !== "number" || Math.abs(proof.verified_qty - qty) > 1e-9) return false
  if (!proof.pick_id) return sameLot.length === 1
  const ids = proof.pick_reservation_ids
  return typeof proof.pick_id === "string" && Array.isArray(ids) && ids.length === sameLot.length
    && sameLot.every(other => {
      const match = other.verification_snapshot as Record<string, unknown> | null
      return ids.includes(other.reservation_id) && match?.pick_id === proof.pick_id
    })
}
