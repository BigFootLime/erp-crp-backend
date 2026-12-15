import { beforeEach,expect,it,vi } from "vitest"
import { projectReturnLabels, readReturnPrintReference, type ReturnMovement } from "./receipt-return-labels.repository"
import { remainingIsolation, type ReturnExit } from "./receipt-return-exits.repository"

const mocks=vi.hoisted(()=>({query:vi.fn(),stock:vi.fn()}))
vi.mock("../../../config/database",()=>({default:{query:mocks.query}}))
vi.mock("../../production/repository/production-references.repository",()=>({repoGetReceiptStockReference:mocks.stock}))

const scope={receptionId:"reception",lineId:"ligne",ofId:75,movementId:"entree",lotId:"lot"}
function row(patch:Partial<ReturnMovement>={}):ReturnMovement {
  const base={movement_id:"entree",movement_no:"SM-1",quantity:5,lot_id:"lot",lot_code:"TR-FINI",isolated:false,printable:true,
    origin_id:"source",issue_id:"depart",unit:"u",of_id:75,of_number:"OF-75",mp_references:["MP-1"],tr_reference:"TR-17",
    distribution:null,...patch}
  return {plan:{lotId:base.lot_id,lotCode:base.lot_code,ofId:75,movementId:base.movement_id,unit:"u",
    batches:[{pieces:base.quantity,copies:1,lane:base.isolated?null:"FREE"}]},...base}
}
const stock={lot_id:"lot",lot_code:"TR-FINI",quality_status:"LIBERE",printable:true,client_code:"tiers",unit_cost:42,
  article_reference:"AXE",article_designation:"Axe",piece_indice:"B",of_references:["OF-75","AUTRE-OF"],
  mp_references:["AUTRE-MP"],tr_references:["AUTRE-TR"],
  receipt_labels:{quantity:5,batches:[{pieces:5,copies:1,lane:"FREE"}],affairs:[{reference:"AUTRE"}]}}
const exit:ReturnExit={origin_id:"source",issue_id:"depart",lot_id:"lot",movement_id:"sortie",quantity:2,for_next_operation:false}
beforeEach(()=>{ vi.resetAllMocks() })

it("ne renvoie que la projection imprimable du mouvement et les références prouvées",async()=>{
  mocks.query.mockResolvedValueOnce({rows:[row()]})
  mocks.stock.mockResolvedValueOnce(stock)
  const result=await readReturnPrintReference(scope)
  expect(mocks.query.mock.calls[0][1]).toEqual(["reception","ligne","entree","lot",75])
  expect(result).toMatchObject({client_code:null,of_references:["OF-75"],mp_references:["MP-1"],tr_references:["TR-17"],
    article_reference:"AXE",receipt_labels:{quantity:5,affairs:[]}})
  expect(JSON.stringify(result)).not.toMatch(/AUTRE|unit_cost|tiers/)
})
it("ne présente pas le lot du traitement précédent comme matière du deuxième départ",async()=>{
  mocks.query.mockResolvedValueOnce({rows:[row({mp_references:["MP-8011"],tr_reference:"TR-0012"})]})
  mocks.stock.mockResolvedValueOnce({...stock,mp_references:["TR-0011"],tr_references:["TR-0011","TR-0012"]})
  const labels=await readReturnPrintReference(scope)
  expect(labels).toMatchObject({mp_references:["MP-8011"],tr_references:["TR-0012"]})
  const sql=mocks.query.mock.calls[0][0]
  for(const predicate of ["origin.line_id=p.supplier_order_line_id","origin.operation_id=op.id",
    "origin.of_id=op.of_id","mp.id=origin.material_origin_id"]) expect(sql).toContain(predicate)
  expect(sql.slice(sql.indexOf("FROM public.reception_subcontract_origins b"))).not.toContain("issued.lot_id")
})
it.each([[],[row({printable:false})],[row({lot_id:"autre"})],[row({of_id:76})],
  [row({movement_id:"autre"})],[row({plan:null})],[row({quantity:0})]].map(rows=>({rows})))("ne lit pas Stock hors du périmètre %#",async ({rows})=>{
  mocks.query.mockResolvedValueOnce({rows})
  await expect(readReturnPrintReference(scope)).rejects.toMatchObject({status:404})
  expect(mocks.stock).not.toHaveBeenCalled()
})
it.each([{lot_id:"autre"},{quality_status:"QUARANTAINE"},{printable:false},{receipt_labels:null},
  {receipt_labels:{quantity:5,batches:[{pieces:1,copies:5,lane:"FREE"}]}}])("refuse un plan devenu obsolète %#",async patch=>{
  mocks.query.mockResolvedValueOnce({rows:[row()]})
  mocks.stock.mockResolvedValueOnce({...stock,...patch})
  await expect(readReturnPrintReference(scope)).rejects.toMatchObject({status:404})
})
it("ne propose chaque mouvement qu’une fois et conserve l’entrée antérieure à la dérogation",()=>{
  const first=row()
  const concession=row({quantity:1,movement_id:"accord",movement_no:"SM-2",lot_id:"lot2",lot_code:"LOT2"})
  const initial=projectReturnLabels([first,first,concession],[],true)
  expect(initial.stockMovements.map(o=>o.quantity)).toEqual([5,1])
  expect(initial.labelPlans.map(o=>o.movementId)).toEqual(["entree","accord"])
  expect(initial.labels?.movementId).toBe("accord")
  expect(projectReturnLabels([first],[],false).labelPlans).toEqual([])
})
it.each([1,5])("supprime le plan d’origine après sortie de %i sur 5",async quantity=>{
  const isolated=row({isolated:true})
  const departures=[{...exit,quantity}]
  expect(remainingIsolation(departures,"source","depart","lot",5)).toEqual({remaining:5-quantity,next:0})
  expect(projectReturnLabels([isolated],departures,true).labelPlans).toEqual([])
  mocks.query.mockResolvedValueOnce({rows:[isolated]}).mockResolvedValueOnce({rows:departures})
  await expect(readReturnPrintReference(scope)).rejects.toMatchObject({status:404})
  expect(mocks.stock).not.toHaveBeenCalled()
  const sql=mocks.query.mock.calls[1][0]
  for(const guard of ["RETURN_SUPPLIER","NC_SCRAP","SUBCONTRACT_CUSTOMER_CONCESSION","sent.status='POSTED'",
    "rev.reversal_of_id=sent.id","ml.lot_id=nc.lot_id","d.stock_movement_id=sent.id"])expect(sql).toContain(guard)
})
it("ne confond ni les origines ni les lots et ne compte une dérogation qu’une fois",()=>{
  const accepted={...exit,for_next_operation:true}
  const foreign=[{...exit,origin_id:"autre"},{...exit,issue_id:"autre"},{...exit,lot_id:"autre"}]
  expect(remainingIsolation([...foreign,accepted,accepted],"source","depart","lot",5)).toEqual({remaining:3,next:2})
  expect(projectReturnLabels([row({isolated:true})],foreign,true).labelPlans[0].qualityStatus).toBe("QUARANTAINE")
})
