import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import db from "../../../config/database"
import { repoListPlanningEvents } from "../../planning/repository/planning.repository"
import { repoArchiveMachineUnavailability, repoCreateMachineUnavailability, repoGetMachineParkContext, repoListMachineUnavailability } from "./machine-park.repository"

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1"
  && /^postgres(?:ql)?:\/\/[^/]+@(?:127\.0\.0\.1|localhost):\d+\/cerp_test(?:\?|$)/.test(process.env.DATABASE_URL ?? "")

describe.skipIf(!isolated)("Entretien sur une seule machine du parc", () => {
  let machineId: string
  const audit = {
    user_id: 0, ip:"127.0.0.1", user_agent:"vitest", device_type:"desktop", os:"test",
    browser:"test", path:"/api/v1/production/machines", page_key:"production-machines",client_session_id:null,
  }
  const now=Date.now()
  const day=(h:number)=>new Date(now+h*3_600_000).toISOString()
  const maintenance=(start:number, end:number,source="machine_park")=>repoCreateMachineUnavailability({
    machineId, audit, body: { cause:"PREVENTIVE_MAINTENANCE",source,start_ts:day(start),end_ts:day(end),comment:"Scie fictive" },
  })
  const cancel=(id:string,start:number,end:number)=>repoArchiveMachineUnavailability({
    machineId, unavailabilityId:id, audit, expected: { start_ts:day(start), end_ts:day(end) },
  })

  beforeAll(async () => {
    const users = await db.query("SELECT id FROM public.users WHERE username='KEENAN'")
    audit.user_id=Number(users.rows[0]?.id)
    expect(audit.user_id).toBeGreaterThan(0)
  })
  beforeEach(async()=>{
    machineId = randomUUID()
    await db.query("INSERT INTO public.machines(id,code,name) VALUES($1,$2,'Machine fictive pour entretien')",[machineId,"REC-MNT-"+machineId.slice(0,8)])
  })
  afterAll(()=>db.end())
  it("distingue la fermeture de l’atelier des simples notes de planning",async()=>{
    const slot = await repoCreateMachineUnavailability({
      machineId, audit, body: { cause:"WORKSHOP_CLOSURE",source:"machine_park",start_ts:day(180),end_ts:day(182) },
    })
    const events=await repoListPlanningEvents({machine_id:machineId,from:day(179),to:day(183),limit:8,offset:0,include_archived:false})
    expect(events.items.find(item=>item.id===slot.planning_event_id)).toMatchObject({
      kind:"CUSTOM", machine_unavailable:true, title:"Indisponibilité machine — Fermeture de l’atelier",
    })
    await cancel(slot.id,180,182)
  })
  it("deux saisies simultanées d’un même créneau bloquent deux heures une seule fois",async()=>{
    const attempts = await Promise.allSettled([maintenance(24,26),maintenance(24,26)])
    expect(attempts.filter(result=>result.status==="fulfilled")).toHaveLength(1)
    expect(attempts.find(result=>result.status==="rejected")).toMatchObject({reason:{code:"MACHINE_UNAVAILABILITY_OVERLAP"}})
    const context=await repoGetMachineParkContext(machineId)
    expect(context).toMatchObject({available_now:true,active_unavailability:null,planned_minutes_next_7d:120})
    expect(context!.upcoming_unavailability).toHaveLength(1)
    const id=context!.upcoming_unavailability[0].id
    await cancel(id,24,26)
    expect(await repoGetMachineParkContext(machineId)).toMatchObject({planned_minutes_next_7d:0,upcoming_unavailability:[]})
    const slots=await repoListMachineUnavailability(machineId,{include_archived:true})
    expect(slots.find(slot=>slot.id===id)).toMatchObject({status:"CANCELLED",archived_at:expect.any(String)})
  })
  it("refuse l’annulation après changement des horaires",async()=>{
    const slot = await maintenance(30,32)
    await expect(cancel(slot.id,30,31)).rejects.toMatchObject({code:"MACHINE_SLOT_CHANGED"})
    await cancel(slot.id,30,32)
  })
  it("conserve un arrêt commencé et les occurrences du calendrier",async()=>{
    const live = await maintenance(-2,1)
    const recurring = await maintenance(45,47,"maintenance_schedule")
    await expect(cancel(live.id,-2,1)).rejects.toMatchObject({code:"MACHINE_SLOT_CHANGED"})
    await expect(cancel(recurring.id,45,47)).rejects.toMatchObject({code:"MACHINE_SCHEDULE_MANAGED"})
    const context = await repoGetMachineParkContext(machineId)
    expect(context).toMatchObject({available_now:false,active_unavailability:{id:live.id},upcoming_unavailability:[{id:recurring.id}]})
  })
  it("exclut les créneaux terminés du temps restant à planifier",async()=>{
    const before = await repoGetMachineParkContext(machineId)
    const done = await maintenance(66,69)
    await db.query("UPDATE public.planning_events SET status='DONE' WHERE id=$1",[done.planning_event_id])
    const after = await repoGetMachineParkContext(machineId)
    expect(after!.planned_minutes_next_7d).toBe(before!.planned_minutes_next_7d)
    expect(after!.upcoming_unavailability.some(slot=>slot.id===done.id)).toBe(false)
  })
})
