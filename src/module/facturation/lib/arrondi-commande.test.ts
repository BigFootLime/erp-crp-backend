import { describe, it, expect } from "vitest"
import { computeExactDocumentTotals, computeExactLineTotals } from "../domain/decimal-money"
import { computeDocumentTotals, computeLineTotals } from "./totals"

describe("Cohérence commande et facture", () => {
  it("arrondit le demi-centime HT avant la TVA sur la ligne", () => {
    const line = { quantite: 10, prix_unitaire_ht: 12.35, remise_ligne: 5, taux_tva: 20 }
    expect(computeLineTotals(line)).toEqual({ total_ht: 117.33, total_tva: 23.47, total_ttc: 140.80 })
    expect(computeDocumentTotals([line, line], 0)).toMatchObject({ total_ht: 234.66, total_ttc: 281.60 })
  })

  it("respecte les décimales de prix, de quantité et les remises intégrales", () => {
    expect(computeLineTotals({ quantite: 0.125, prix_unitaire_ht: 8.04 }).total_ht).toBe(1.01)
    expect(computeLineTotals({ quantite: 1e-6, prix_unitaire_ht: 5000 }).total_ht).toBe(0.01)
    expect(computeLineTotals({ quantite: 3, prix_unitaire_ht: 0, taux_tva: 20 }).total_ttc).toBe(0)
    expect(computeDocumentTotals([{ quantite: 3, prix_unitaire_ht: 4 }], 100).total_ttc).toBe(0)
  })
})

it("arrondit une seule fois après la remise de ligne, même sous le demi-centime", () => {
  const result = computeExactLineTotals({quantity:"1",unitPriceExTax:"0.005",discountPercent:"0.0001",taxRatePercent:"20"})
  expect(result.totalExTax).toBe("0.00")
  expect(computeLineTotals({quantite:1,prix_unitaire_ht:0.005,remise_ligne:0.0001,taux_tva:20}).total_ht).toBe(0)
})

it("applique la remise globale sur les composantes HT et TVA comme la facture", () => {
  const target = computeExactDocumentTotals([{quantity:"1",unitPriceExTax:"0.03",discountPercent:"0",taxRatePercent:"20"}],"50")
  expect(target).toMatchObject({totalExTax:"0.02",totalTax:"0.01",totalInclTax:"0.03"})
  expect(computeDocumentTotals([{quantite:1,prix_unitaire_ht:0.03,taux_tva:20}],50))
    .toMatchObject({total_ht:0.02,total_tva:0.01,total_ttc:0.03})
})
