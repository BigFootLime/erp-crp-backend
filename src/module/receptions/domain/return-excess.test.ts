import { describe, expect, it } from 'vitest'
import { separateUnidentifiedReturn } from './return-excess'

describe('custody ceiling', () => {
  const line = { treatmentReturn: true as const, treatmentCustody: 100, remaining: 100, subcontractBillingMode: 'FLAT_FEE' as const }
  const input = { lineId:'id', expectedVersion:'v', quantity:101, isolateQuantity:1, packs:[], supplierLotCode:null,
    destination:null, overReceiptReason:'Une pièce sans origine' }
  it('keeps the submitted count intact and admits only the entrusted pieces', () => {
    expect(separateUnidentifiedReturn(line,input,true).quantity).toBe(100)
    expect(input.quantity).toBe(101)
  })
  it('preserves ordinary receipts and partial returns', () => {
    const ordinary={...input,quantity:98,isolateQuantity:undefined}
    expect(separateUnidentifiedReturn(line,ordinary,false)).toBe(ordinary)
  })
  it('refuses missing rights',()=>expect(()=>separateUnidentifiedReturn(line,input,false)).toThrow())
  it.each([{treatmentCustody:99},{treatmentCustody:undefined},{treatmentReturn:undefined},{remaining:98}])('requires current matching custody %o', x=>{
    expect(()=>separateUnidentifiedReturn({...line,...x},input,true)).toThrow()
  })
  it.each([{quantity:101.1},{overReceiptReason:'  '},{isolateQuantity:2},{destination:{magasinId:'X',emplacementId:2}}])('rejects mismatched evidence %o',x=>{
    expect(()=>separateUnidentifiedReturn(line,{...input,...x},true)).toThrow()
  })
})
