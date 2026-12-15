import { beforeEach, describe, expect, it, vi } from "vitest"
import { quarantineBatches } from "./receipt-packaging.repository"
import { repoGetReceiptStockReference } from "./production-references.repository"

const mocks = vi.hoisted(() => ({ query:vi.fn(), inventory:vi.fn() }))
vi.mock("../../../config/database", () => ({ default:{ query:mocks.query } }))
vi.mock("../../stock/services/stock.service", () => ({ listConsolidatedInventorySVC:mocks.inventory }))

const batches = [{pieces:10,copies:2,lane:null},{pieces:6,copies:1,lane:null}]
const input = {ofId:75,movementId:"posted-quarantine"}
const row = {lot_id:"isolated",lot_code:"LOT-Q",treatment_code:"TR-17",of_number:"OF-75",
  quality_status:"QUARANTAINE",printable:true,label_batches:batches,unit:"u",quantity:26}

describe("sachets en quarantaine", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.inventory.mockResolvedValue({items:[{lot_id:"isolated",article_reference:"F26",article_designation:"Axe",
      of_references:[],mp_references:["MP-1"],tr_references:[]}]})
  })
  it("applique le conditionnement figé sans affecter de piste ou d’affaire", () => {
    expect(quarantineBatches({mode:"LOT",lotSize:10},26)).toEqual(batches)
    expect(quarantineBatches({mode:"UNIT",lotSize:null},251)).toEqual([
      {pieces:1,copies:250,lane:null},{pieces:1,copies:1,lane:null}])
    expect(quarantineBatches(null,2.125)).toEqual([{pieces:2.125,copies:1,lane:null}])
    expect(quarantineBatches({mode:"LOT",lotSize:0},7)).toEqual([{pieces:7,copies:1,lane:null}])
    expect(quarantineBatches(null,2,[{pieces:2,copies:1,lane:"DELIVERY",affaire_id:22}]))
      .toEqual([{pieces:2,copies:1,lane:null}])
  })
  it("n’applique pas une répartition de livraison sur un lot unitaire isolé", () => {
    expect(quarantineBatches({mode:"UNIT",lotSize:null},4,[{pieces:4,copies:1,lane:"DELIVERY",affaire_id:22}]))
      .toEqual([{pieces:1,copies:4,lane:null}])
  })
  it.each([["PLAN-11","A"],["COMPOSANT",null]])("garde la référence et l’indice du lot, pas le dernier indice actif (%s)", async (reference,index) => {
    mocks.query.mockResolvedValueOnce({rows:[{...row,frozen_reference:reference,frozen_index:index}]})
    expect(await repoGetReceiptStockReference(input)).toMatchObject({article_reference:reference, piece_indice:index})
  })
  it("refuse de lier une affaire à un lot bloqué", async () => {
    mocks.query.mockResolvedValueOnce({rows:[{...row,quality_status:"BLOQUE",
      label_batches:[{pieces:26,copies:1,lane:"DELIVERY",affaire_id:7}]}]})
    expect(await repoGetReceiptStockReference(input)).not.toHaveProperty("receipt_labels")
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })
  it("relit le mouvement autonome du traitement uniquement pour la bonne origine et l’OF", async () => {
    mocks.query.mockResolvedValueOnce({rows:[row]})
    const res = await repoGetReceiptStockReference(input)
    expect(res).toMatchObject({quality_status:"QUARANTAINE",printable:true,of_references:["OF-75"],
      tr_references:["TR-17"],receipt_labels:{quantity:26,batches,affairs:[]}})
    const [sql,args] = mocks.query.mock.calls[0]
    expect(args).toEqual(["posted-quarantine",75])
    for (const predicate of ["m.id=$1::uuid","op.of_id=$2::bigint","m.status='POSTED'","lot.lot_status='QUARANTAINE'",
      "SUBCONTRACT_QUARANTINE_STOCK","q.details->>'sourceIssueId'","reversal.reversal_of_id=m.id","ml.lot_id"])
      expect(sql).toContain(predicate)
  })
  it.each([{printable:false},{label_batches:[]},{quantity:25},
    {label_batches:[{pieces:26,copies:1,lane:"FREE"}]}])("refuse un plan obsolète ou incohérent %o", async patch => {
    mocks.query.mockResolvedValueOnce({rows:[{...row,...patch}]})
    expect(await repoGetReceiptStockReference(input)).not.toHaveProperty("receipt_labels")
  })
  it("n’invente pas de libération sur un ancien bon sans statut", async () => {
    mocks.query.mockResolvedValueOnce({rows:[{...row,quality_status:null,printable:null}]})
    expect(await repoGetReceiptStockReference(input)).toMatchObject({quality_status:null, printable:false})
  })
})
