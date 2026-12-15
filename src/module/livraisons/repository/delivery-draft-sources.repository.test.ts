import { describe, expect, it, vi } from "vitest"
import { assertDeliveryDraftSources } from "./delivery-draft-sources.repository"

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
