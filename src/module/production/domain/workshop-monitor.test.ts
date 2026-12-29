import { describe, expect, it } from "vitest"
import { projectWorkshopRoute, type MonitorStage } from "./workshop-monitor"
import { workshopMonitorQuerySchema } from "../validators/production-execution.validators"

const stage = (overrides: Partial<MonitorStage>): MonitorStage => ({
  id: "cut", kind:"DECOUPE", phase:10, status:"RUNNING", conversion:null,
  opening:{good:0,scrap:0,pending:0}, good:0, scrap:0, rework:0, pending:0,
  transfers:[], lots:[], potential:false,...overrides,
})
const edges = [{predecessor:"cut",successor:"machine"}]
describe("Pilotage de production", () => {
  it("sépare les bruts du débit, le potentiel et les pièces de la phase suivante",()=>{
    const [cut,mill] = projectWorkshopRoute({
      target:140, edges, needs:[{operationId:"cut",debitRule:{form:"BAR",piecesPerBlank:35}}],
      stages:[stage({good:3,scrap:1,potential:true,transfers:[{successor:"machine",quantity:3,released:1}]}),
        stage({id:"machine",phase:20,kind:"FRAISAGE",good:7,scrap:2})],
    })
    expect(cut).toMatchObject({unit:"BLANK",target:4,good:3,scrap:1,remaining:0,potentialPieces:105,
      transfers:[{released:1,resulting:35}]})
    expect(mill).toMatchObject({unit:"PIECE",target:140,declared:9,good:7,remaining:131,potentialPieces:null})
  })
  it("ne recommence pas le calcul du rendement si la phase possède déjà sa conversion",()=>{
    const [cut] = projectWorkshopRoute({target:65,edges,
      needs:[{operationId:"cut",debitRule:{form:"BAR",piecesPerBlank:65}}],
      stages:[stage({good:1}),stage({id:"machine",phase:20,kind:"FRAISAGE",conversion:{input:1,output:65}})]})
    expect(cut).toMatchObject({unit:"BLANK",target:1,good:1,remaining:0,potentialPieces:65})
  })
  it("distingue la reprise des en-cours des nouvelles déclarations et ne masque pas les dépassements",()=>{
    const [a,b] = projectWorkshopRoute({
      target:65, edges:[], needs:[], stages:[
        stage({kind:"FRAISAGE",good:64,scrap:1}),stage({kind:"TOURNAGE",id:"turn",good:2,rework:1,pending:2,
          opening:{good:60,scrap:1,pending:0}})],
    })
    expect(a).toMatchObject({target:65,declared:65,good:64,scrap:1,remaining:0,excess:0})
    expect(b).toMatchObject({target:65,declared:5,good:62,remaining:0,excess:1})
  })
  it.each([{date_from:"2026-02-29"},{date_from:"2026-01-03",date_to:"2026-01-02"},
    {pageSize:51},{station:"pointeuse"},{operator_user_id:42}])("refuse un filtre invalide %o",input=>{
    expect(workshopMonitorQuerySchema.safeParse(input).success).toBe(false)
  })
})
