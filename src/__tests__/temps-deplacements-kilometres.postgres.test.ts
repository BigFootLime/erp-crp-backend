import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import pool from "../config/database"
import { createMyKmEntry, decideKmEntry, submitMyKmEntry, type CreateKmInput } from "../module/temps-deplacements/services/temps-deplacements-km.service"
import { createPeriodClosure } from "../module/temps-deplacements/services/temps-deplacements-operations.service"
import { createKmSchema } from "../module/temps-deplacements/validators/temps-deplacements.validators"
import { repoGetKmEntryById, repoListTeamKmEntries } from "../module/temps-deplacements/repository/temps-deplacements-km.repository"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_KM_POSTGRES_TEST === "1" && process.env.CERP_E2E_ISOLATED === "1"
  && process.env.NODE_ENV === "test" && ["postgresql:", "postgres:"].includes(url.protocol) && url.hostname === "127.0.0.1"
  && url.pathname === "/cerp_trajets_fixture" && url.username === "cerp_e2e"
const driver = { id: 3, role: "Employé" }
const reviewer = { id: 1, role: "RH", hrSensitiveWrite: true, hrSensitiveRead: true }
const audit = (user_id = driver.id) => ({ user_id, ip: null, user_agent: null, device_type: null, os: null, browser: null, path: null, page_key: null, client_session_id: null })
const vehicle = "42000000-0000-4000-8000-000000000027"
const employeeId = "42000000-0000-4000-8000-000000000025"
const body = (date: string, extra: Partial<CreateKmInput> = {}) => ({ ...createKmSchema.parse({ date, distance_km:12.35 }), request_id:randomUUID(), ...extra })

describe.runIf(isolated)("Trajets déclarés sur PostgreSQL jetable", () => {
  beforeAll(async () => {
    const { rows } = await pool.query("SELECT current_database() AS name, current_user AS owner, to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable")
    expect(rows[0]).toEqual({name:"cerp_trajets_fixture",owner:"cerp_e2e",disposable:true})
  })
  afterAll(async () => { await pool.end() })

  it("retrouve le même brouillon après perte de la réponse, sans doubler la déclaration ni l’audit", async () => {
    const input=body("2026-04-04")
    const [one,two] = await Promise.all([createMyKmEntry(driver,input,audit()),createMyKmEntry(driver,input,audit())])
    expect(one).toEqual(two)
    expect(one).toMatchObject({employee_id:employeeId,status:"DRAFT",distance_km:12.35})
    expect((await pool.query("SELECT count(*)::int AS n FROM public.erp_audit_logs WHERE entity_id=$1 AND action='temps-deplacements.km.create'",[one.id])).rows[0].n).toBe(1)
    await expect(createMyKmEntry(driver,{...input,distance_km:13.35},audit())).rejects.toMatchObject({status:409,code:"HR_KM_REQUEST_CHANGED"})
    await expect(createMyKmEntry(reviewer,input,audit(1))).rejects.toMatchObject({status:409,code:"HR_KM_REQUEST_CHANGED"})
  })

  it("complète un brouillon avec le véhicule, garde le trajet et valorise les mêmes kilomètres une seule fois", async () => {
    const draft=await createMyKmEntry(driver,body("2026-04-05"),audit())
    await expect(submitMyKmEntry(reviewer,draft.id,audit(1),vehicle)).rejects.toMatchObject({status:403})
    const replies=await Promise.allSettled([submitMyKmEntry(driver,draft.id,audit(),vehicle),submitMyKmEntry(driver,draft.id,audit(),vehicle)])
    expect(replies.filter(x=>x.status==="fulfilled")).toHaveLength(1)
    expect(await repoGetKmEntryById(draft.id)).toMatchObject({status:"SUBMITTED",vehicle_id:vehicle,employee_id:employeeId})
    await expect(decideKmEntry({...driver,hrSensitiveWrite:true},draft.id,"VALIDATED",audit())).rejects.toMatchObject({status:403})
    expect(await decideKmEntry(reviewer,draft.id,"VALIDATED",audit(1))).toMatchObject({
      id:draft.id,status:"VALIDATED",vehicle_id:vehicle,cost_amount:8.0275,cost_currency:"EUR",validated_by:reviewer.id
    })
    await expect(decideKmEntry(reviewer,draft.id,"VALIDATED",audit(1))).rejects.toMatchObject({status:409})
    expect((await pool.query("SELECT count(*)::int AS n FROM public.erp_audit_logs WHERE entity_id=$1 AND action LIKE 'temps-deplacements.km.%'",[draft.id])).rows[0].n).toBe(3)
  })

  it("distingue les trajets personnels dans la file et exige un compteur représentable pour une reprise",async()=>{
    const draft=await createMyKmEntry(reviewer,body("2026-04-04",{vehicle_id:vehicle,submit:true}),audit(1))
    const entryFor=async (id:number) => (await repoListTeamKmEntries({managerUserId:id,isPrivileged:true,status:"SUBMITTED"})).find(k=>k.id===draft.id)
    expect(await entryFor(reviewer.id)).toMatchObject({is_own:true})
    expect(await entryFor(driver.id)).toMatchObject({is_own:false})
    expect(createKmSchema.safeParse(body("2026-04-04",{start_odometer:1.55,end_odometer:2.6})).success).toBe(false)
    expect(createKmSchema.safeParse({date:"2026-02-29"}).success).toBe(false)
  })

  it("ne transmet pas de trajet sans véhicule et ne modifie pas un choix existant",async()=>{
    const draft=await createMyKmEntry(driver,body("2026-04-06"),audit())
    await expect(submitMyKmEntry(driver,draft.id,audit())).rejects.toMatchObject({status:422,code:"HR_KM_VEHICLE_REQUIRED"})
    await expect(submitMyKmEntry(driver,draft.id,audit(),randomUUID())).rejects.toMatchObject({status:422,code:"HR_KM_VEHICLE_UNAVAILABLE"})
    expect(await repoGetKmEntryById(draft.id)).toMatchObject({status:"DRAFT",vehicle_id:null})
    const ready=await createMyKmEntry(driver,body("2026-04-07",{vehicle_id:vehicle}),audit())
    await expect(submitMyKmEntry(driver,ready.id,audit(),randomUUID())).rejects.toMatchObject({status:409,code:"HR_KM_VEHICLE_CHANGED"})
    expect(await submitMyKmEntry(driver,ready.id,audit())).toMatchObject({status:"SUBMITTED",vehicle_id:vehicle})
  })

  it("une clôture et un nouveau trajet en concurrence ne peuvent pas aboutir tous les deux",async()=>{
    const date="2026-04-09"
    const lock=await pool.connect()
    let posting:Promise<unknown> | undefined
    try {
      await lock.query("BEGIN")
      await lock.query("LOCK TABLE public.hr_kilometer_entries IN SHARE MODE")
      posting=createMyKmEntry(driver,body(date),audit())
      const waiting = async () => (await lock.query("SELECT count(*)::int AS n FROM pg_locks WHERE relation='public.hr_kilometer_entries'::regclass AND NOT granted AND mode='RowExclusiveLock'")).rows[0].n
      await expect.poll(waiting,{timeout:3000}).toBeGreaterThan(0)
      const closing=createPeriodClosure(reviewer,{period_start:date,period_end:date,employee_id:employeeId,timezone:"Europe/Paris",reason:"Essai de trajet simultané"},audit(1))
      const results=Promise.allSettled([posting,closing])
      // Wait until closure actually contends with this posting in our disposable DB.
      const blocked = async () => (await lock.query(`
        SELECT count(*)::int AS n FROM pg_locks waiter JOIN pg_locks holder
          USING (database,locktype,classid,objid,objsubid)
        WHERE waiter.locktype='advisory' AND waiter.database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND NOT waiter.granted AND waiter.mode='ExclusiveLock' AND holder.granted AND holder.mode='ShareLock'
      `)).rows[0].n
      await expect.poll(blocked,{timeout:3000}).toBeGreaterThan(0)
      await lock.query("COMMIT")
      const replies=await results
      expect(replies[0].status).toBe("fulfilled")
      expect(replies[1]).toMatchObject({status:"rejected",reason:{code:"HR_PERIOD_PREFLIGHT_FAILED"}})
    } finally {
      await lock.query("ROLLBACK")
      lock.release()
      await posting?.catch(()=>undefined)
    }
  },15000)
})
