import { z } from "zod"
import type { PoolClient } from "pg"
import pool from "../../../config/database"
import { HttpError } from "../../../utils/httpError"
import type { ReceiptLaneDistribution } from "../../production/domain/receipt-lane-distribution"
import { repoGetReceiptStockReference } from "../../production/repository/production-references.repository"
import { readReturnExits, remainingIsolation, type ReturnExit } from "./receipt-return-exits.repository"
import { returnLabelEvidenceSql } from "./receipt-return-labels.sql"

type Db = Pick<PoolClient,"query">
type Line = { receptionId:string; lineId:string }
type Scope = Line & { ofId:number; lotId:string; movementId:string }
export type ReturnMovement = {
  lot_id:string; lot_code:string; movement_id:string; movement_no:string; of_id:number; of_number:string
  origin_id:string | null; issue_id:string | null; tr_reference:string; mp_references:string[]
  unit:string; quantity:number; isolated:boolean; printable:boolean; plan:unknown; distribution:ReceiptLaneDistribution | null
}

const batches = z.array(z.object({
  pieces:z.number().finite().positive(), copies:z.number().int().min(1).max(250),
  lane:z.enum(["DELIVERY","ASSEMBLY","FREE"]).nullable(), affaire_id:z.number().int().positive().optional(),
})).min(1)
const storedPlan = z.object({
  ofId:z.number().int().positive(), movementId:z.string(), lotId:z.string(),lotCode:z.string(),
  qualityStatus:z.enum(["LIBERE","QUARANTAINE"]).optional(), unit:z.string().nullish(), batches,
  affairs:z.array(z.object({affaire_id:z.number().int().positive(),reference:z.string()})).optional(),
})

function planFor(m:ReturnMovement,exits:ReturnExit[]) {
  if (!m.printable) return
  const parsed=storedPlan.safeParse(m.plan)
  if (!parsed.success) return
  const plan=parsed.data
  const status=m.isolated ? "QUARANTAINE" as const : "LIBERE" as const
  if (plan.ofId!==m.of_id || plan.movementId!==m.movement_id || plan.lotId!==m.lot_id || plan.lotCode!==m.lot_code ||
      (plan.qualityStatus && plan.qualityStatus!==status) ||
      (plan.unit && plan.unit.trim().toUpperCase()!==m.unit.trim().toUpperCase()) ||
      plan.batches.reduce((n,b)=>n+b.pieces*b.copies,0)!==m.quantity ||
      plan.batches.some(b=>!Number.isSafeInteger(b.pieces) && (!m.isolated || b.copies!==1 || plan.batches.length!==1))) return
  if (m.isolated && (!m.origin_id || !m.issue_id || plan.batches.some(b=>!!b.lane || !!b.affaire_id) ||
      remainingIsolation(exits,m.origin_id,m.issue_id,m.lot_id,m.quantity).remaining!==m.quantity)) return
  const selected=new Set(plan.batches.map(b=>b.affaire_id))
  return {...plan,qualityStatus:status,unit:m.unit,affairs:plan.affairs?.filter(a=>selected.has(a.affaire_id)) ?? []}
}

export function projectReturnLabels(rows:ReturnMovement[],exits:ReturnExit[],canPrint:boolean) {
  const unique=new Map<string,ReturnMovement>()
  for (const row of rows) if (!unique.has(row.movement_id)) unique.set(row.movement_id,row)
  const labelPlans=[]
  const stockMovements=[]
  for (const row of unique.values()) {
    const plan=canPrint ? planFor(row,exits) : undefined
    if (plan) labelPlans.push(plan)
    if (!row.isolated) stockMovements.push({
      movementId:row.movement_id,movementNo:row.movement_no,lotCode:row.lot_code,quantity:row.quantity,unit:row.unit,
      laneDistribution:row.distribution && {
        physical_routing_applied:row.distribution.physical_routing_applied,received_quantity:row.distribution.received_quantity,
        destinations:row.distribution.destinations.map(({lane,quantity,location_label})=>({lane,quantity,location_label})),
      },
    })
  }
  // Existing C05 readers only recognize the most recent printable finished lot.
  const labels=labelPlans.filter(plan=>plan.qualityStatus==="LIBERE").at(-1)
  return {labelPlans,stockMovements,...(labels ? {labels} : {})}
}

export async function readReturnLabels(tx:Db,scope:Line,exits:ReturnExit[],canPrint:boolean) {
  const rows=await tx.query<ReturnMovement>(returnLabelEvidenceSql,[scope.receptionId,scope.lineId,null,null,null])
  return projectReturnLabels(rows.rows,exits,canPrint)
}

function unavailable(): never {
  throw new HttpError(404,"SUBCONTRACT_LABEL_UNAVAILABLE","Étiquettes indisponibles. Relisez le retour et la quantité encore en stock.")
}

export async function readReturnPrintReference(scope:Scope) {
  const {receptionId,lineId,movementId,lotId,ofId}=scope
  const proof=await pool.query<ReturnMovement>(returnLabelEvidenceSql,[receptionId,lineId,movementId,lotId,ofId])
  const m=proof.rows[0]
  if (proof.rows.length!==1 || !m || m.movement_id!==movementId || m.lot_id!==lotId || m.of_id!==ofId) unavailable()
  const plan=planFor(m,m.isolated ? await readReturnExits(pool,lineId) : [])
  if (!plan) unavailable()
  // Only after proving the whole line/operation/movement link, reuse the
  // production reader. Never pass its full inventory response to this route.
  const stock=await repoGetReceiptStockReference({ofId,movementId}).catch(error=>{
    if (error instanceof HttpError && error.status===404) unavailable()
    throw error
  })
  const current=stock.receipt_labels
  if (!stock.printable || stock.quality_status!==plan.qualityStatus || stock.lot_id!==lotId ||
    stock.lot_code!==m.lot_code || !current || current.quantity!==m.quantity ||
    current.batches.length!==plan.batches.length || current.batches.some((bag,i)=>{
      const expected=plan.batches[i]
      return !expected || bag.lane!==expected.lane || bag.pieces!==expected.pieces ||
        bag.copies!==expected.copies || bag.affaire_id!==expected.affaire_id
    })) unavailable()
  return {
    ...(stock.stock_date && {stock_date:stock.stock_date}),
    lot_id:lotId,lot_code:m.lot_code,quality_status:plan.qualityStatus,printable:true as const,
    receipt_labels:{quantity:m.quantity,unit:m.unit,batches:plan.batches,affairs:[]},
    ...(stock.article_code && {article_code:stock.article_code}),
    article_reference:stock.article_reference,piece_indice:stock.piece_indice,article_designation:stock.article_designation,
    client_code:null,of_references:[m.of_number],mp_references:m.mp_references,tr_references:[m.tr_reference],
  }
}
