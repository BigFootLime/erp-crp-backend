import type { Request, Response } from "express"
import { z } from "zod"
import { HttpError } from "../../../utils/httpError"
import { resolveAccessProfile } from "../../access-control/services/access-control.service"
import {
  type ToolMovementTarget, readToolTargetChoices, readToolMovementJournal,
} from "../repository/tool-movement.repository"

const choiceQuery = z.object({
  kind:z.enum(["affaire","machine"]),
  history:z.enum(["true","false"]).optional(),
  q:z.string().trim().max(100).default(""),
}).strict()

const journalQuery = z.object({
  id_outil:z.coerce.number().int().positive().max(2147483647).optional(),
  affaire_id:z.coerce.number().int().positive().safe().optional(),
  machine_id:z.string().uuid().optional(),
  before:z.coerce.number().int().positive().max(2147483647).optional(),
  limit:z.coerce.number().int().min(1).max(100).default(30),
}).strict()

// A grant for Outillage is not a grant to search customers, orders or
// production records. Return only the identifiers required by the picker.
async function targetRights(req: Request) {
  if (!req.user) throw new HttpError(401,"UNAUTHORIZED","Authentification requise")
  const profile = await resolveAccessProfile(req.user.id)
  const allowed = (key:string) => !!profile && (profile.is_superadmin ||
    profile.modules.some(module => module.module_key === key && module.allowed))
  return {
    affaire:allowed("affaires"),
    machine:allowed("production") || allowed("methodes-parc-machines"),
    of:allowed("production"),
  }
}

function denied(): never {
  throw new HttpError(403,"TOOL_DESTINATION_FORBIDDEN","Votre compte ne permet pas de consulter cette destination.")
}

export async function assertToolTargetAccess(req:Request, target:ToolMovementTarget) {
  if (target.affaire_id || target.machine_id) {
    const rights = await targetRights(req)
    if ((target.affaire_id && !rights.affaire) || (target.machine_id && !rights.machine)) denied()
  }
}

// Pre-existing responses are still used by the price view and the tool sheet.
export async function visibleToolMovements<T extends {affaire_id:number | null}>(req:Request, rows:T[]) {
  if (!rows.some(item => item.affaire_id != null) || (await targetRights(req)).affaire) return rows
  return rows.map(item=>({...item,affaire_id:null}))
}

export async function assertToolTargetRights(req:Request, target:ToolMovementTarget) {
  await assertToolTargetAccess(req,target)
  const header = req.get("Idempotency-Key")
  if (!header) return target.idempotency_key
  const key = z.string().trim().uuid().parse(header)
  if (target.idempotency_key && key.toLowerCase() !== target.idempotency_key.toLowerCase()) {
    throw new HttpError(422,"TOOL_REQUEST_KEY_MISMATCH","Les confirmations ne correspondent pas. Reprenez la saisie.")
  }
  return key
}

export async function toolTargetChoices(req:Request, res:Response) {
  const {kind,q,history} = choiceQuery.parse(req.query)
  const rights = await targetRights(req)
  if (!rights[kind]) denied()
  res.setHeader("Cache-Control", "private, no-store")
  return res.json({items:await readToolTargetChoices(kind,q,history==="true")})
}

export async function toolMovementJournal(req:Request, res:Response) {
  const filters = journalQuery.parse(req.query)
  const rights = await targetRights(req)
  if ((filters.affaire_id && !rights.affaire) || (filters.machine_id && !rights.machine)) denied()
  res.setHeader("Cache-Control", "private, no-store")
  return res.json(await readToolMovementJournal(filters,rights))
}
