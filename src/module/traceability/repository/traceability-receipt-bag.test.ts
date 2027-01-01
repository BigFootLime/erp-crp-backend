import {beforeEach, describe, expect, it, vi} from "vitest"
import {capabilitiesForRole} from "../domain/traceability-policy"
import {__resetUnaccentCache, repoSearchTraceability, type SearchParams} from "./traceability-search.repository"

const query = vi.hoisted(() => vi.fn())
vi.mock("../../../config/database", () => ({default:{query}}))
vi.mock("./traceability-neighbors.repository", () => ({visibleDocumentByCode:vi.fn()}))

const params: SearchParams = {
  term:"LOT-2027-000001-1", caps:capabilitiesForRole("Admin",true), types:new Set(["lot"]),
  limit:10, offset:0,
}
const receipt = {
  id:"lot", code:"LOT-2027-000001", label:"Bague", quantity:200, posted:true, status:"LIBERE",
  batches:[{lane:"DELIVERY",copies:1,pieces:199},{lane:"FREE",copies:1,pieces:1}],
}

beforeEach(() => {
  __resetUnaccentCache()
  query.mockReset().mockResolvedValueOnce({rows:[]}) // unaccent
})

describe("Traçabilité des sachets de mise au stock", () => {
  it.each([[1,"199 pièces · Livraison"],[2,"1 pièce · Stock libre"]])("retrouve le lot par le numéro de sachet %i", async (position,text) => {
    query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[receipt]})
    const term = "lot-2027-000001-"+position
    const result = await repoSearchTraceability({...params,term})
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toMatchObject({
      type:"lot",id:receipt.id,code:receipt.code,matched_bag_code:term.toUpperCase(),
      context:"Sachet "+position+" · "+text+" à l’entrée",
    })
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("r.lot_id=l.id"),[receipt.code])
  })
  it("donne la priorité au lot exact même si son numéro ressemble à un sachet",async()=>{
    query.mockResolvedValueOnce({rows:[{type:"lot",id:"other",code:params.term,rank:0}]})
    expect((await repoSearchTraceability(params)).hits[0]).toMatchObject({id:"other",code:params.term})
    expect(query).toHaveBeenCalledTimes(2)
  })
  it("ne recherche pas de sachet sans visibilité des lots ou si le filtre les exclut",async()=>{
    await repoSearchTraceability({...params,caps:{...params.caps,read:false}})
    expect(query).toHaveBeenCalledTimes(1)
    query.mockResolvedValueOnce({rows:[]})
    await repoSearchTraceability({...params,types:new Set(["of"])})
    expect(query).toHaveBeenCalledTimes(2)
  })
  it.each([
    {rows:[receipt,receipt]}, {rows:[{...receipt,posted:false}]},
    {rows:[{...receipt,quantity:198}]}, {rows:[{...receipt,batches:[]}]},
  ])("aucun rapprochement sur une entrée ambiguë, annulée ou incohérente",async result=>{
    query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce(result)
    expect((await repoSearchTraceability(params)).hits).toEqual([])
  })
  it("ne relie pas un numéro de sachet inexistant",async()=>{
    query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[receipt]})
    expect((await repoSearchTraceability({...params,term:receipt.code+"-3"})).hits).toEqual([])
  })
  it("signale une recherche partielle en cas de refus sur les entrées",async()=>{
    query.mockResolvedValueOnce({rows:[]}).mockRejectedValueOnce({code:"42501"})
    expect(await repoSearchTraceability(params)).toMatchObject({partial:true,hits:[]})
  })
})
