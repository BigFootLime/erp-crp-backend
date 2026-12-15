import { beforeEach,expect,it,vi } from "vitest"
import { resolveModuleAccessKeysForRequest } from "../../access-control/domain/module-catalog"
import { getReturnPrintReference } from "./receipt-processing.controller"

const mocks=vi.hoisted(()=>({rights:vi.fn(),read:vi.fn()}))
vi.mock("../../stock/domain/consumable-access",()=>({consumableAccountRights:mocks.rights}))
vi.mock("../repository/receipt-return-labels.repository",()=>({readReturnPrintReference:mocks.read}))
vi.mock("../../production/controllers/production.controller",()=>({}))
vi.mock("../../audit-logs/repository/audit-logs.repository",()=>({}))
vi.mock("../repository/receipt-processing.repository",()=>({}))
vi.mock("../repository/receptions.repository",()=>({}))
vi.mock("../repository/receipt-tool-stock.repository",()=>({}))
vi.mock("../repository/receipt-subcontract.repository",()=>({}))
vi.mock("../repository/receipt-operator-control.repository",()=>({}))
vi.mock("../repository/receipt-subcontract-supplier.repository",()=>({}))
vi.mock("../repository/receipt-return-control.repository",()=>({}))

const id="11111111-1111-4111-8111-111111111111"
const lineId="22222222-2222-4222-8222-222222222222"
const movementId="33333333-3333-4333-8333-333333333333"
const lotId="44444444-4444-4444-8444-444444444444"
const valid={params:{id,lineId,movementId},query:{ofId:"77",lotId}}
async function read(changes:object={}) {
  const next=vi.fn()
  const res={json:vi.fn(),setHeader:vi.fn()}
  await getReturnPrintReference({...valid,...changes} as never,res as never,next)
  return {next,res}
}
beforeEach(()=>{
  vi.resetAllMocks()
  mocks.rights.mockResolvedValue({treatmentReturn:true,documents:false,receive:false})
  mocks.read.mockResolvedValue({lot_id:lotId})
})

it("limite l’exception Stock au seul GET des étiquettes du retour",()=>{
  const path=`/receptions/${id}/lines/${lineId}/operator-control/return/stock-movements/${movementId}/stock-reference`
  expect(resolveModuleAccessKeysForRequest("/api/v1"+path+"?ofId=77","GET")).toEqual(["stock"])
  expect(resolveModuleAccessKeysForRequest(path+"/suffix","GET")).toEqual(["qualite"])
  expect(resolveModuleAccessKeysForRequest(path,"POST")).toEqual(["qualite"])
  expect(resolveModuleAccessKeysForRequest(`/production/ofs/77/stock-movements/${movementId}/stock-reference`,"GET")).toEqual(["production"])
})
it("accepte Stock sans Production et sans cache",async()=>{
  const {next,res}=await read()
  expect(next).not.toHaveBeenCalled()
  expect(mocks.read).toHaveBeenCalledWith({receptionId:id,lineId,movementId,lotId,ofId:77})
  expect(res.setHeader).toHaveBeenCalledWith("Cache-Control","private, no-store")
  expect(res.json).toHaveBeenCalledWith({lot_id:lotId})
})
it.each([true,false])("interdit un profil sans traitement, même en consultation Qualité %s",async documents=>{
  mocks.rights.mockResolvedValue({treatmentReturn:false,documents})
  const {next}=await read()
  expect(next).toHaveBeenCalledWith(expect.objectContaining({status:403}))
  expect(mocks.read).not.toHaveBeenCalled()
})
it("refuse les terminaux avant recherche de référence",async()=>{
  const {next}=await read({terminal:{}})
  expect(next).toHaveBeenCalledWith(expect.objectContaining({status:403,code:"TERMINAL_KIND_FORBIDDEN"}))
  expect(mocks.read).not.toHaveBeenCalled()
})
it.each([{query:{ofId:"77"}},{query:{lotId}},{query:{ofId:"0",lotId}},{query:{ofId:"1e2",lotId}},
  {query:{ofId:["7","8"],lotId}},{query:{...valid.query,scope:"ALL"}},{params:{...valid.params,movementId:"bad"}},
  {params:{...valid.params,id:"bad"}},{params:{...valid.params,lineId:"bad"}}])("refuse les coordonnées non valides %o",async changes=>{
    const {next}=await read(changes)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({status:400}))
    expect(mocks.read).not.toHaveBeenCalled()
  })
