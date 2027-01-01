import { describe, expect, it, vi } from "vitest"
import { assertDeliveryDraftSources, assertDeliveryDraftQuantities } from "./delivery-draft-sources.repository"

const client = { client_id: "002" }
describe("Origine des lignes d’un bon de livraison manuel", () => {
  it.each([{}, { lignes: [{}] }, { commande_id: 7, lignes: [{ commande_ligne_id: 12 }, {}] }])(
    "écarte un bon sans origine avant sa numérotation", async (input) => {
      const query = vi.fn()
      await expect(assertDeliveryDraftSources({ query }, { ...client, ...input }))
        .rejects.toMatchObject({ status: 422, code: "DELIVERY_PREPAYMENT_LINE_SOURCE_REQUIRED" })
      expect(query).not.toHaveBeenCalled()
    }
  )
  it("contrôle toutes les lignes et leur client, y compris si l’en-tête est renseigné", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: "12" }] })
    await expect(assertDeliveryDraftSources({ query }, {
      ...client, commande_id: 7, affaire_id: 4, lignes: [{ commande_ligne_id: 12 }, { commande_ligne_id: 8 }],
    })).rejects.toMatchObject({ code: "DELIVERY_ALLOCATION_SOURCE_MISMATCH" })
    expect(query).toHaveBeenCalledWith(expect.stringContaining("command.client_id = $1"), ["002", 7, 4, [12, 8]])
  })
  it("accepte un en-tête sourcé à compléter et une ligne de la même affaire", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: "12" }] })
    await assertDeliveryDraftSources({ query }, { ...client, affaire_id: 4 })
    await assertDeliveryDraftSources({ query }, { ...client, lignes: [{ commande_ligne_id: 12 }] })
    expect(query).toHaveBeenCalledTimes(2)
  })
})

describe("Solde d’une commande à préparer", () => {
  it("sans ligne, ne bloque aucune commande", async () => {
    const query = vi.fn()
    await assertDeliveryDraftQuantities({ query }, [])
    expect(query).not.toHaveBeenCalled()
  })

  it("verrouille chaque origine une fois puis cumule les deux lignes du BL", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: 8 }] })
      .mockResolvedValueOnce({ rows: [{ remaining: "4.000", proposed: "5", unit: "pce", line: 1 }] })
    await expect(assertDeliveryDraftQuantities({ query }, [
      { commande_ligne_id: 8, quantite: 2 },
      { commande_ligne_id: 8, quantite: 3 },
    ])).rejects.toMatchObject({
      status: 409, code: "DELIVERY_QUANTITY_EXCEEDS_REMAINDER", message: expect.stringContaining("4 pce"),
    })
    expect(query.mock.calls[0]).toEqual([expect.stringContaining("ORDER BY id FOR NO KEY UPDATE"), [[8]]])
    expect(JSON.parse(query.mock.calls[1][1][0]).map((v: {quantite:number}) => v.quantite)).toEqual([2, 3])
  })

  it("sur modification, retire seulement la ligne remplacée du cumul", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: 8 }] }).mockResolvedValueOnce({ rows: [] })
    const lineId = "00000000-0000-4000-8000-000000000008"
    await assertDeliveryDraftQuantities({query}, [{ commande_ligne_id: 8, quantite: 4 }], lineId)
    expect(query.mock.calls[1][1][1]).toBe(lineId)
    expect(query.mock.calls[1][0]).toContain("l.id IS DISTINCT FROM scope.replaced_id")
  })
})
