import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../config/database"
import { repoCreateProject, repoUpsertMember, withTransaction, type AuditContext } from "../module/project-office/repository/project-office.repository"
import { repoGetErrorById } from "../module/project-office/repository/project-office-report.repository"
import { createErrorRecord, listErrorRecords, patchErrorRecord } from "../module/project-office/services/project-office-report.service"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_PO_ERRORS_PG === "1"

describe.runIf(isolated)("Journal des erreurs du projet fictif", () => {
  afterAll(async () => { await pool.end() })
  it("sépare les droits et interdit deux corrections concurrentes de la même erreur", async () => {
    const actors = (await pool.query<{ id:number; role:string }>(
      "SELECT id::int, role::text FROM public.users WHERE username IN ('E2E_ACCOUNTANT', 'E2E_PLANNER', 'E2E_OPERATOR') ORDER BY id"
    )).rows
    expect(actors).toHaveLength(3)
    const [owner, reader, outside] = actors
    const audit = (id: number): AuditContext => ({
      user_id:id, ip:null, user_agent:null, device_type:null, os:null, browser:null, path:null, page_key:null, client_session_id:null,
    })
    const project = await withTransaction(async tx => {
      const row = await repoCreateProject(tx, {
        code:"ERR-"+randomUUID().slice(0,8), name:"Suivi fictif", description:null, owner_id: owner.id,
        status:"ACTIVE", visibility:"PRIVATE", start_date:null, target_date:null,
      })
      await repoUpsertMember(tx, {project_id:row.id, user_id:reader.id, role:"VIEWER"})
      return row
    })
    const create = (ref:string) => createErrorRecord(owner,project.id,{ title:"Écran indisponible",severity:"HIGH",error_message:ref },audit(owner.id))
    const left = await create("REF-1")
    const right = await create("REF-2")
    const correct = (actor: typeof owner, summary:string) => patchErrorRecord(actor,right.id,{
      status:"FIXED",expected_status:"OPEN",fix_summary:summary,
    },audit(actor.id))
    await expect(correct(reader,"Tentative refusée")).rejects.toMatchObject({status:403})
    const races = await Promise.allSettled([correct(owner,"Premier avis"),correct(owner,"Second avis")])
    expect(races.filter(r => r.status === "fulfilled")).toHaveLength(1)
    expect(races.find(r => r.status === "rejected")).toMatchObject({reason:{status:409,code:"PO_ERROR_STATE_CHANGED"}})
    expect(await repoGetErrorById(left.id)).toMatchObject({status:"OPEN",fix_summary:null})
    expect(await repoGetErrorById(right.id)).toMatchObject({status:"FIXED",fixed_by:owner.id})
    const history=await pool.query("SELECT action FROM public.erp_audit_logs WHERE entity_type='project_error_records' AND entity_id=$1 AND action='project-office.error.update'",[right.id])
    expect(history.rowCount).toBe(1)
    await expect(listErrorRecords(owner,project.id)).resolves.toHaveLength(2)
    await expect(listErrorRecords(owner,project.id,true)).resolves.toMatchObject({can_write:true})
    await expect(listErrorRecords(reader,project.id,true)).resolves.toMatchObject({can_write:false})
    await expect(listErrorRecords(outside,project.id,true)).rejects.toMatchObject({status:404})
  })
})
