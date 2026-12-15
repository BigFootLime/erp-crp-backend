import { describe, expect, it } from "vitest"
import { departureMatchesScan, isCurrentLotScan, isVerifiedCartAllocation } from "./delivery-lot-verification"

const source = { reservation_id: "r", article_id: "p", lot_id: "l" }
const proof = { ...source, verified_qty: 2, qty_consumed_at_scan: 3 }
const allocation = {
  ...source, quantite: 2, reservation_consumed: 3, verification_snapshot: proof, verified_at: "2026-12-14",
}

describe("Lot vérifié pour un départ", () => {
  it("réserve les anciennes vérifications au premier départ", () => {
    expect(isCurrentLotScan({}, 0)).toBe(true)
    expect(isCurrentLotScan({}, 1)).toBe(false)
    expect(isCurrentLotScan({ qty_consumed_at_scan: "3" }, 3)).toBe(false)
  })
  it("suit la consommation et la quantité contrôlée", () => {
    expect(isVerifiedCartAllocation(allocation)).toBe(true)
    for (const change of [{ reservation_consumed: 5 }, { quantite: 3 }, { verified_at: null },
      { reservation_id: "r2" }, { article_id: "p2" }, { lot_id: "l2" }, { verification_snapshot: null }]) {
      expect(isVerifiedCartAllocation({ ...allocation, ...change })).toBe(false)
    }
  })
})

describe("Un seul geste par lot et par départ", () => {
  const part = (id: string, qty: number) => ({
    ...source, reservation_id: id, verified_by: 7, verified_at: "2026-12-14", qty_consumed: 0,
    verification_snapshot: { ...source, reservation_id: id, pick_id: "g1", pick_reservation_ids: ["a", "b"], qty_consumed_at_scan: 0, verified_qty: qty },
  })
  const a = part("a", 3)
  const b = part("b", 2)
  it("n'autorise que le même ensemble et la même répartition", () => {
    expect(departureMatchesScan(a, [b, a], 3)).toBe(true)
    expect(departureMatchesScan(a, [a], 3)).toBe(false)
    expect(departureMatchesScan(a, [a, b], 2)).toBe(false)
    expect(departureMatchesScan(a, [a, { ...b, verification_snapshot: { ...b.verification_snapshot, pick_id: "g2" } }], 3)).toBe(false)
  })
  it("écarte toute reprise du même contrôle et tout scan sans auteur", () => {
    expect(departureMatchesScan({ ...a, qty_consumed: 1 }, [a, b], 3)).toBe(false)
    expect(departureMatchesScan({ ...a, verified_by: null }, [a, b], 3)).toBe(false)
  })
})
