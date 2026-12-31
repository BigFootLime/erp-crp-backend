import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../config/database"
import { repoCreateProject, repoUpsertMember, withTransaction, type AuditContext } from "../module/project-office/repository/project-office.repository"
import { repoGetProjectStats } from "../module/project-office/repository/project-office-report.repository"
import { listEvidence } from "../module/project-office/services/project-office-registers.service"
import { addEvidenceToWorkPackage, createWorkPackage, addDependency, getGanttData, getKanbanData, getWorkPackageDetail, listWorkPackages, patchWorkPackage } from "../module/project-office/services/project-office-work.service"
import { createWorkPackageSchema, createMilestoneSchema, listWorkPackagesQuerySchema, patchWorkPackageSchema } from "../module/project-office/validators/project-office.validators"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_PO_TASKS_PG === "1"

describe("Dates et versions du calendrier", () => {
  it("refuse les dates impossibles et une version sans modification", () => {
    expect(createWorkPackageSchema.safeParse({ project_id:randomUUID(),title:"Usinage",start_date:"2026-02-29" }).success).toBe(false)
    expect(patchWorkPackageSchema.safeParse({ due_date:"2026-04-31" }).success).toBe(false)
    expect(createMilestoneSchema.safeParse({ name:"Essai",due_date:"0000-02-01" }).success).toBe(false)
    expect(patchWorkPackageSchema.safeParse({ expected_updated_at:"version" }).success).toBe(false)
    expect(patchWorkPackageSchema.safeParse({ progress_percent:0 }).success).toBe(true)
  })
})

async function fixture() {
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
        code:"CAL-"+randomUUID().slice(0,8), name:"Suivi fictif", description:null, owner_id: owner.id,
        status:"ACTIVE", visibility:"PRIVATE", start_date:null, target_date:null,
      })
      await repoUpsertMember(tx, {project_id:row.id, user_id:reader.id, role:"VIEWER"})
      return row
    })
    const create = (title: string, fields: Record<string, unknown> = {}) => createWorkPackage(owner,createWorkPackageSchema.parse({
      project_id:project.id,title,...fields,
    }),audit(owner.id))
    const page = (extra: Record<string,unknown> = {}) => listWorkPackagesQuerySchema.parse({
      project_id:project.id,page:1,pageSize:10,...extra,
    })
    return {project,owner,reader,outside,audit,create,page}
}

describe.runIf(isolated)("Tâches du calendrier local", () => {
  afterAll(async () => { await pool.end() })
  it("présente les mêmes droits sur les quatre lectures et refuse une écriture en lecture seule", async () => {
    const {project,owner,reader,outside,audit,create,page} = await fixture()
    const item = await create("Tâche privée")
    for (const actor of [owner, reader]) {
      const expected = {can_write:actor === owner}
      await expect(getGanttData(actor,project.id)).resolves.toMatchObject(expected)
      await expect(getKanbanData(actor,project.id)).resolves.toMatchObject(expected)
      await expect(listWorkPackages(actor,page())).resolves.toMatchObject(expected)
      await expect(getWorkPackageDetail(actor,item.id)).resolves.toMatchObject(expected)
    }
    await expect(getWorkPackageDetail(outside,item.id)).rejects.toMatchObject({status:404})
    await expect(patchWorkPackage(reader,item.id,{progress_percent:42},audit(reader.id))).rejects.toMatchObject({status:403})
  })
  it("renvoie uniquement les preuves de la tâche du projet consultable", async () => {
    const {project,owner,reader,outside,audit,create} = await fixture()
    const first = await create("Lot de contrôle")
    const other = await create("Seconde pièce")
    for (const wp of [first,other]) await addEvidenceToWorkPackage(owner,wp.id,{
      type:"TEST",title:wp.title,url:null,description:null,
    },audit(owner.id))
    const selection = {project_id:project.id,work_package_id:other.id,page:1,pageSize:100}
    await expect(listEvidence(reader,selection)).resolves.toMatchObject({total:1,items:[{title:other.title}]})
    await expect(listEvidence(outside,selection)).rejects.toMatchObject({status:404})
  })
  it("compare les versions en transaction et enregistre la progression réellement appliquée", async () => {
    const {owner,audit,create} = await fixture()
    const item = await create("Modification commune")
    const change = (progress_percent:number) => patchWorkPackage(owner,item.id,patchWorkPackageSchema.parse({
      progress_percent,expected_updated_at:item.updated_at,
    }),audit(owner.id))
    const outcomes = await Promise.allSettled([change(15),change(35)])
    expect(outcomes.filter(r=>r.status==="fulfilled")).toHaveLength(1)
    expect(outcomes.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409,code:"PO_WP_CHANGED"}})
    await expect(change(70)).rejects.toMatchObject({status:409,code:"PO_WP_CHANGED"})
    const first = await getWorkPackageDetail(owner,item.id)
    expect([15,35]).toContain(first.work_package.progress_percent)
    expect(first.activity.filter(a=>a.action==="update")).toHaveLength(1)
    await patchWorkPackage(owner,item.id,{status:"DONE"},audit(owner.id))
    const result = await getWorkPackageDetail(owner,item.id)
    expect(result.work_package.progress_percent).toBe(100)
    expect(result.activity.find(a=>a.action==="update")).toMatchObject({
      before_json:{progress_percent:first.work_package.progress_percent},after_json:{status:"DONE",progress_percent:100},
    })
    expect((await create("Déjà réalisée",{status:"DONE"})).progress_percent).toBe(100)
  })
  it("retrouve toutes les tâches d’un compteur, même au-delà de la première page", async () => {
    const {owner,project,create,page} = await fixture()
    await create("À relire",{due_date:"2001-02-02",status:"REVIEW"})
    await create("Bloquée",{due_date:"2001-02-09",status:"BLOCKED"})
    await create("Terminée",{due_date:"2001-02-01",status:"DONE"})
    await create("Annulée",{due_date:"2001-02-01",status:"CANCELLED"})
    await create("Sans échéance")
    const stats = await repoGetProjectStats(project.id)
    expect(stats).toMatchObject({wp_open:3,wp_late:2,wp_blocked:1})
    for (const [filters,count] of [[{focus:"open"},stats.wp_open],[{focus:"late"},stats.wp_late],[{status:"BLOCKED"},stats.wp_blocked]] as const) {
      const ids = new Set<string>()
      for (let n=1;n<=count;n++) {
        const response = await listWorkPackages(owner,page({...filters,page:n,pageSize:1}))
        expect(response.total).toBe(count)
        ids.add(response.items[0].id)
      }
      expect(ids.size).toBe(count)
    }
    await expect(listWorkPackages(owner,page({q:"Bloquée",focus:"late"}))).resolves.toMatchObject({total:1})
    await expect(listWorkPackages(owner,page({q:"Annulée",focus:"late"}))).resolves.toMatchObject({total:0})
  })
  it("interdit deux changements de parents simultanés qui formeraient une boucle", async () => {
    const {owner,audit,create} = await fixture()
    const [a,b] = await Promise.all([create("Lot A"),create("Lot B")])
    const attach = (from:string,parent_id:string) => patchWorkPackage(owner,from,{parent_id},audit(owner.id))
    const pair = await Promise.allSettled([attach(a.id,b.id),attach(b.id,a.id)])
    expect(pair.filter(r=>r.status==="fulfilled")).toHaveLength(1)
    expect(pair.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409,code:"PO_WP_PARENT_CYCLE"}})
  })
  it("refuse deux liens bloquants opposés créés au même instant", async () => {
    const {owner,audit,create} = await fixture()
    const [a,b] = await Promise.all([create("Étape A"),create("Étape B")])
    const link = (from:string,target_work_package_id:string) => addDependency(owner,from,{target_work_package_id,dependency_type:"BLOCKS"},audit(owner.id))
    const pair = await Promise.allSettled([link(a.id,b.id),link(b.id,a.id)])
    expect(pair.filter(r=>r.status==="fulfilled")).toHaveLength(1)
    expect(pair.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409,code:"PO_DEP_CYCLE"}})
  })
  it("garde une numérotation disponible après import d’une référence longue", async () => {
    const {create} = await fixture()
    await create("Historique",{code:"IMPORT-20260918-000123-456789"})
    const a=await create("Fraisage")
    const b=await create("Finition")
    expect(a.code).toMatch(/^WP-\d{3,}$/)
    expect(b.code).not.toBe(a.code)
  })
})
