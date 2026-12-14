import {describe,it,expect} from 'vitest';
import {supplierPoLineDetails,supplierPoPriceSupplement,type SupplierPurchaseOrderSnapshot} from './commande-fournisseur-official-pdf';
const line:SupplierPurchaseOrderSnapshot['lines'][number]={position:1,reference:null,designation:'Fixture',unit:'u',quantity:'18',unit_price_ht:'6',discount_pct:'0',vat_pct:'20',net_ht:'128',need_date:null};
describe('frozen supplier PDF price breakdown',()=>{
  it('explains a frozen twenty euro supplement without guessing its historical rule',()=>expect(supplierPoPriceSupplement(line)).toBe(20));
  it('accounts for a separately rounded commercial discount',()=>expect(supplierPoPriceSupplement({...line,discount_pct:'10',net_ht:'117.20'})).toBe(20));
  it('omits zero supplements',()=>expect(supplierPoPriceSupplement({...line,net_ht:'108'})).toBeNull());
  it('does not invent missing price information',()=>expect(supplierPoPriceSupplement({...line,unit_price_ht:null})).toBeNull());
});

describe('frozen supplier requirements',()=>{
  it('distinguishes the purchased length from the cut and reports the documents actually required at receipt',()=>{
    const details=supplierPoLineDetails({...line,unit:"barre",quantity:"1",stock_unit:"mm",conversion_factor:"3000.000",
      required_certificate:"CERTIFICAT_MATIERE",quality_requirements:[
        {type:"SPECIFICATION",valeur:"longueur_mm : 60 mm minimum",obligatoire:true},
        {type:"SPECIFICATION",valeur:"EN 10204 3.1",obligatoire:true},
        {type:"LOT",valeur:"Repérage du lot",obligatoire:true},
        {type:"AUTRE",valeur:"Schéma",obligatoire:false},
      ],expected_documents:["Rapport"]})
    expect(details).toMatch(/3.?000 mm par barre/)
    expect(details).toContain("60 mm minimum")
    expect(details).toContain("EN 10204 3.1")
    expect(details).toContain("Repérage du lot")
    expect(details).toContain("CCPU")
    expect(details).toContain("Rapport")
    expect(details).toMatch(/facultatif.*Schéma/i)
  })
  it('leaves old snapshots unchanged and never discloses internal ties on an official order',()=>{
    expect(supplierPoLineDetails({...line,net_ht:"108"})).toBeNull()
    const old=supplierPoLineDetails({...line,internal_source:{article:"ART-123",order:"OF-123"}})
    expect(old).not.toMatch(/ART-123|OF-123|CCPU/)
  })
})
