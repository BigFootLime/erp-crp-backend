import { describe, expect, it } from "vitest"

import { preparationCartQuerySchema } from "./livraisons.validators"

describe("preparationCartQuerySchema", () => {
  it("n’ajoute les unités qu’aux paniers qui les demandent", () => {
    expect(preparationCartQuerySchema.parse({}).include_balance).toBeUndefined()
    expect(preparationCartQuerySchema.parse({include_balance:"true"}).include_balance).toBe(true)
    expect(preparationCartQuerySchema.parse({include_balance:"false"}).include_balance).toBe(false)
    expect(preparationCartQuerySchema.safeParse({include_balance:"invalid"}).success).toBe(false)
    expect(preparationCartQuerySchema.parse({}).include_units).toBeUndefined()
    expect(preparationCartQuerySchema.parse({include_units:"true"}).include_units).toBe(true)
    expect(preparationCartQuerySchema.parse({include_units:"false"}).include_units).toBe(false)
    expect(preparationCartQuerySchema.safeParse({include_units:"invalid"}).success).toBe(false)
  })
  it("accepte les filtres de l'atelier BL", () => {
    expect(
      preparationCartQuerySchema.parse({
        q: "CMD-2026",
        client_id: "CLIENT-999",
        source_scope: "OLD",
        page: "2",
        pageSize: "50",
      })
    ).toEqual({
      q: "CMD-2026",
      client_id: "CLIENT-999",
      source_scope: "OLD",
      page: 2,
      pageSize: 50,
    })
  })

  it("limite la préparation manuelle à une ligne de commande identifiée", () => {
    expect(preparationCartQuerySchema.parse({ manual_commande_ligne_id: "136" }).manual_commande_ligne_id).toBe(136)
    for (const id of ["", "0", "-2", "1.5", "9007199254740993"]) {
      expect(preparationCartQuerySchema.safeParse({ manual_commande_ligne_id: id }).success).toBe(false)
    }
  })

  it("refuse un filtre de base inconnu", () => {
    expect(() => preparationCartQuerySchema.parse({ source_scope: "LEGACY" })).toThrow()
  })
})
