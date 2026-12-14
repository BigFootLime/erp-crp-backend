import { describe, expect, it } from "vitest"
import { receiptLabelBatches, type PackagingTarget } from "./receipt-packaging"

describe("Conditionnement au retour de fabrication ou de traitement", () => {
  const lot = {mode:"LOT",lotSize:10} as const
  const free = (quantity:number):PackagingTarget[] => [{quantity,lane:"FREE"}]
  const mixed:PackagingTarget[] = [
    {quantity:16,lane:"DELIVERY",affaire_id:5}, {quantity:6,lane:"DELIVERY",affaire_id:6},
    {quantity:3,lane:"ASSEMBLY"}, {quantity:12,lane:"FREE"},
  ]
  it.each([[6,[6]],[10,[10]],[16,[10,6]],[20,[10,10]],[26,[10,10,6]]])("respecte les %i pièces réellement reçues", (quantity, portions) => {
    const labels=receiptLabelBatches(lot,free(quantity))
    expect(labels.flatMap(row=>Array(row.copies).fill(row.pieces))).toEqual(portions)
  })
  it("n'assemble jamais deux pistes ou deux affaires sur la même étiquette",()=>{
    expect(receiptLabelBatches(lot,mixed)).toEqual([
      {pieces:10,copies:1,lane:"DELIVERY",affaire_id:5},{pieces:6,copies:1,lane:"DELIVERY",affaire_id:5},
      {pieces:6,copies:1,lane:"DELIVERY",affaire_id:6},{pieces:3,copies:1,lane:"ASSEMBLY"},
      {pieces:10,copies:1,lane:"FREE"},{pieces:2,copies:1,lane:"FREE"},
    ])
  })
  it("fractionne les demandes Brother à 250 étiquettes unitaires sans perdre de pièce",()=>{
    const result=receiptLabelBatches({mode:"UNIT",lotSize:null},free(504))
    expect(result.map(item=>[item.pieces,item.copies])).toEqual([[1,250],[1,250],[1,4]])
  })
  it("accepte les sachets manuels d'une livraison et garde le calcul de la piste libre",()=>{
    const dispatch=mixed.slice(0,1).concat(mixed.slice(3))
    const bag=(pieces:number)=>({pieces,copies:1,lane:"DELIVERY" as const,affaire_id:5})
    const saved=receiptLabelBatches(lot, dispatch, [bag(7),bag(9)])
    expect(saved.map(item=>item.pieces)).toEqual([7,9,10,2])
    expect(()=>receiptLabelBatches(lot,dispatch,[bag(7)])).toThrow(/quantité/)
    expect(()=>receiptLabelBatches(lot,dispatch,[{...bag(16),affaire_id:6}])).toThrow(/affaire/)
    expect(()=>receiptLabelBatches(lot,free(12),[{pieces:6,copies:2,lane:"FREE"}])).toThrow(/libre/)
  })
  it("refuse les sachets de plusieurs pièces en mode unitaire",()=>{
    expect(()=>receiptLabelBatches({mode:"UNIT",lotSize:null},[{quantity:3,lane:"ASSEMBLY"}],
      [{pieces:3,copies:1,lane:"ASSEMBLY"}])).toThrow(/unitaire/)
  })
})