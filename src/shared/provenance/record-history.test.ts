import { describe,it,expect,vi } from "vitest"
import { recordHistory } from "./record-history"
const req={user:{id:1}} as Parameters<typeof recordHistory>[0]
const db={query:vi.fn()}
describe("Traçabilité de consultation",()=>{
  it("n’interroge ni compte anonyme, ni terminal, ni source inconnue",async()=>{
    for(const result of [
      recordHistory({} as typeof req,"clients","001",db),
      recordHistory({...req,terminal:{} as never},"clients","001",db),
      recordHistory(req,"users" as never,"1",db),
      recordHistory(req,"clients",undefined,db),
    ]) expect(await result).toEqual({})
    expect(db.query).not.toHaveBeenCalled()
  })
  it("conserve le code client exact et le paramètre lié",async()=>{
    db.query.mockResolvedValueOnce({rows:[]})
    expect(await recordHistory(req,"clients","001",db)).toEqual({})
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("r.client_id=$1::varchar"),["001"])
  })
  it("préserve la fiche en cas de métadonnées indisponibles",async()=>{
    db.query.mockRejectedValueOnce(Error("offline"))
    expect(await recordHistory(req,"machines","x",db)).toEqual({})
  })
})
