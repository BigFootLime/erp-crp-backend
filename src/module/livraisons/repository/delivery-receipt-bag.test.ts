import {describe, expect, it, vi} from "vitest"
import {matchReceiptBag, verifyReceiptBag} from "./delivery-receipt-bag"

const reservation = {reservation_id:"saved",location_id:"lane",stock_batch_id:"batch",delivery_affair_id:2}
const receipt = {
  id:"initial", quantity:200, usable:true,
  batches:[{lane:"DELIVERY",pieces:199,copies:1,affaire_id:2},{lane:"FREE",pieces:1,copies:1}],
  routing:{physical_routing_applied:true,destinations:[{
    lane:"DELIVERY",location_id:"lane",stock_batch_id:"batch",reservations:[{reservation_id:"saved"}],
  }]},
}

describe("Sachet imprimé à l’entrée en stock", () => {
  it("retrouve les 199 pièces à livrer sans prendre la pièce libre", () => {
    expect(matchReceiptBag(receipt,1,[reservation],199)).toEqual({receipt_id:"initial",position:1,lane:"DELIVERY",quantity:199})
    expect(() => matchReceiptBag(receipt,2,[reservation],1)).toThrow(/stock libre/)
    expect(() => matchReceiptBag(receipt,1,[reservation],200)).toThrow(/ne couvre pas/)
  })
  it("compte les copies, y compris les groupes précédents", () => {
    const plan = {...receipt,batches:[{lane:"ASSEMBLY",pieces:25,copies:4},{lane:"DELIVERY",pieces:50,copies:2}]}
    expect(() => matchReceiptBag(plan,4,[reservation],25)).toThrow(/montage/)
    expect(matchReceiptBag(plan,5,[reservation],50).position).toBe(5)
    expect(matchReceiptBag(plan,6,[reservation],20).position).toBe(6)
    expect(() => matchReceiptBag(plan,7,[reservation],20)).toThrow()
  })
  it.each([{location_id:"free"},{stock_batch_id:"other"},{reservation_id:"new"},{delivery_affair_id:3}])(
    "refuse une autre réservation ou une autre affectation %o", difference => {
      expect(() => matchReceiptBag(receipt,1,[reservation,{...reservation,...difference}],199)).toThrow(/réservation/)
    },
  )
  it.each([{usable:false},{quantity:199},{routing:null},{batches:[]},{batches:[{copies:1,pieces:200,lane:"DELIVERY"}]}])(
    "exige une entrée intacte et sans ambiguïté %o", difference => {
      expect(() => matchReceiptBag({...receipt,...difference},1,[reservation],1)).toThrow()
    },
  )
  it.each(["LOT-1","LOT-10-0","LOT-10-01","LOT-10-3-1","LOT-11-1"])("refuse %s sans consulter d’autre lot", async code => {
    const query = vi.fn()
    await expect(verifyReceiptBag({query},"id","LOT-10",code,[reservation],1)).rejects.toMatchObject({code:"LOT_SCAN_MISMATCH"})
    expect(query).not.toHaveBeenCalled()
  })
  it("ne choisit pas entre deux entrées et garde le code entier pour rechercher toute collision", async () => {
    const query = vi.fn().mockResolvedValueOnce({rows:[receipt,receipt]}).mockResolvedValueOnce({rows:[]})
    for (let i=0;i<2;i++) {
      await expect(verifyReceiptBag({query},"id","LOT-10","LOT-10-1",[reservation],199)).rejects.toMatchObject({code:"DELIVERY_BAG_MISMATCH"})
    }
    expect(query).toHaveBeenCalledWith(expect.stringContaining("collision.lot_code = $2"),["id","LOT-10-1"])
  })
})
