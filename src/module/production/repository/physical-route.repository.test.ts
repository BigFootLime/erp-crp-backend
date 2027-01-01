import { describe, expect, it } from "vitest"
import { physicalPhaseQuantities } from "./physical-route.repository"
import { taskFromRow } from "../../planning/repository/planning-central.repository"

function route(target: number, piecesPerBlank = 4) {
  return {
    target,
    stages: ["DECOUPE", "FRAISAGE", "CONTROLE"].map(kind => ({
      id: kind, kind, status: "TODO", conversion: null as { input: number; output: number } | null,
    })),
    edges: [{ predecessor: "DECOUPE", successor: "FRAISAGE" }, { predecessor: "FRAISAGE", successor: "CONTROLE" }],
    needs: [{ operationId: "DECOUPE", debitRule: { form: "BAR", piecesPerBlank } }],
  }
}

describe("Quantité physique à planifier par phase", () => {
  it.each([[100, 25], [200, 50], [599, 150], [600, 150], [601, 151]])(
    "planifie %i pièces en partant de %i bruts entiers", (total, blanks) => {
      expect(physicalPhaseQuantities(route(total))).toEqual([
        { id: "DECOUPE", target: blanks, blank: true },
        { id: "FRAISAGE", target: total, blank: false },
        { id: "CONTROLE", target: total, blank: false },
      ])
    })

  it("déduit le débit partiel sans multiplier le temps de réglage", () => {
    const [cut] = physicalPhaseQuantities(route(600))
    const row = { id: "op:cut", of_id: 1, source: "OPERATION", quantity: cut.target, order_quantity: 600, blank: cut.blank,
      setup_minutes: 0, unit_minutes: 6, good: 25, scrap: 0, rework: 0, status: "RUNNING", created_at: "2027-01-01" }
    expect(taskFromRow(row)).toMatchObject({
      quantity: 150, quantityUnit: "BLANK", orderQuantity: 600, estimate: { remainingMinutes: 750 },
    })
    expect(taskFromRow({ ...row, good: 0, setup_minutes: 8 })).toMatchObject({ estimate: { remainingMinutes: 908 } })
  })

  it("applique une seule fois la conversion explicite de la gamme", () => {
    const explicit = route(600)
    explicit.stages[1].conversion = { input: 1, output: 4 }
    expect(physicalPhaseQuantities(explicit).map(s => s.target)).toEqual([150, 600, 600])
    explicit.stages[1].conversion = { input: 2, output: 1 }
    expect(physicalPhaseQuantities(explicit).map(s => s.target)).toEqual([1200, 600, 600])
  })

  it("garde les pièces pour les jeux multi-matières à rendements distincts", () => {
    const mixed = route(600)
    mixed.needs.push({ operationId: "DECOUPE", debitRule: { form: "BAR", piecesPerBlank: 2 } })
    expect(physicalPhaseQuantities(mixed)[0]).toMatchObject({ target: 600, blank: false })
  })

  it("ignore une phase annulée et n’applique aucun multiplicateur à deux successeurs", () => {
    const branch = route(600)
    branch.stages.unshift({ id: "old", kind: "DECOUPE", status: "CANCELLED", conversion: null })
    expect(physicalPhaseQuantities(branch).map(s => s.target)).toEqual([150, 600, 600])
    branch.edges.push({ predecessor: "DECOUPE", successor: "CONTROLE" })
    expect(physicalPhaseQuantities(branch)[0].target).toBe(600)
  })
})
