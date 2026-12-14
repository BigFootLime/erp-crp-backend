import { describe,expect,it } from "vitest"
import { inspectedGoodQuantity, treatmentDistribution } from "./treatment-distribution"

const defect = {verdict:"NON_CONFORME",appearance:"NOK",comment:"Une pièce rayée"} as const
const sorted = {...defect,quantityGood:5,goodAppearanceConfirmed:true,disposition:"AS_IS"} as const

describe("Retour de traitement • bonnes et isolées",()=>{
  it("n'autorise que les bonnes après tri, avec ou sans NC",()=>{
    for (const disposition of ["AS_IS","SUPPLIER_NC"] as const) {
      const record = treatmentDistribution(6,{...sorted,disposition})
      expect(record).toMatchObject({quantityGood:5,quantityIsolated:1,disposition})
      expect(inspectedGoodQuantity({quantity:6,recorded:{...defect,...record}})).toBe(5)
    }
  })
  it("garde en prison l'origine historiquement refusée, et conserve la NC d'un ancien client",()=>{
    expect(inspectedGoodQuantity({quantity:6,recorded:defect})).toBe(0)
    expect(treatmentDistribution(6,defect)).toMatchObject({quantityIsolated:6,quantityGood:0,disposition:"SUPPLIER_NC"})
  })
  it("ne crédite jamais un total ambigu ou non contrôlé",()=>{
    expect(inspectedGoodQuantity({quantity:6})).toBe(0)
    expect(inspectedGoodQuantity({quantity:6,recorded:{...sorted,quantityIsolated:3}})).toBe(0)
    expect(inspectedGoodQuantity({quantity:6,recorded:{...sorted,quantityIsolated:1,goodAppearanceConfirmed:false}})).toBe(0)
  })
  it("reconnaît la totalité si le contrôle est conforme",()=>{
    const ok = {verdict:"CONFORME",appearance:"OK"} as const
    expect(treatmentDistribution(6,ok)).toEqual({quantityGood:6,quantityIsolated:0})
    expect(inspectedGoodQuantity({quantity:6,recorded:ok})).toBe(6)
    expect(()=>treatmentDistribution(6,{...ok,quantityGood:4})).toThrow()
  })
  it.each([{quantityGood:-1},{quantityGood:1.75},{quantityGood:6},{quantityGood:7},
    {goodAppearanceConfirmed:false},{disposition:undefined},{comment:" "}] as const)("refuse une déclaration invalide %j",value=>{
    expect(()=>treatmentDistribution(6,{...sorted,...value})).toThrow()
  })
})
