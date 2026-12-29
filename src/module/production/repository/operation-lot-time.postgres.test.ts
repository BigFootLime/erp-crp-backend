import { randomUUID } from "node:crypto"
import { afterAll, expect, it, vi } from "vitest"

import pool from "../../../config/database"
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture"
import { repoLoadAsbuiltEnrichment } from "../../asbuilt/repository/asbuilt-enrichment.repository"
import { repoGetPlanningIntelligenceSnapshot } from "../../planning/repository/planning-intelligence.repository"
import { capabilitiesForRole } from "../../traceability/domain/traceability-policy"
import { repoHydrateNodesBatched } from "../../traceability/repository/traceability-hydrate.repository"
import { copyPieceOperationsToOf } from "../domain/of-generation"
import { listExecutionsQuerySchema } from "../validators/production-execution.validators"
import { repoExecutionIndicators, repoListExecutions } from "./production-execution.repository"
import { repoReorderOfOperations, repoUpdateOrdreFabricationOperation, repoGetOfReadiness, repoGetOrdreFabrication, repoGetOrdreFabricationTree } from "./production.repository"
import { listOperations } from "./of-versioning.repository"
import { repoDossier, repoWorklist } from "./station.repository"

const url = new URL(process.env.DATABASE_URL || 'http://invalid')
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash

afterAll(async()=>{if(isolated)await pool.end()})

// Exercise the real read models in one rolled-back transaction. Setup is
// charged once. 30 min + 7.5 min × 2 × 10 pieces × 1.2 = 210 minutes.
it.runIf(isolated)("compare le temps pointé à la charge de la série, du poste au dossier de traçabilité", async()=>{
  const f=await seedProductionWorkbenchFixture()
  const tx=await pool.connect()
  // Pool reads fan out in parallel. Serialize only in this test so every
  // statement sees the same uncommitted fixture on a single pg client.
  let previous:Promise<unknown>=Promise.resolve()
  const serial=(text:string,values?:unknown[])=>{
    const current=previous.then(()=>tx.query(text,values))
    previous=current.catch(()=>undefined)
    return current
  }
  const read=vi.spyOn(pool,"query").mockImplementation(serial as typeof pool.query)
  try {
    await tx.query("BEGIN")
    const userId=f.audit.user_id!
    const ofId=Number((await tx.query("INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,quantite_lancee,statut,created_by,updated_by) VALUES($1,'901',$2,$3,10,'BROUILLON',$4,$4) RETURNING id",[f.code+"-DUREE",f.article,f.piece,userId])).rows[0].id)
    const range={date_from:"2000-01-01",date_to:"2099-01-01"}
    const before=await repoExecutionIndicators(range)
    await tx.query("UPDATE public.pieces_techniques_operations SET tp=.5,tf_unit=.125,qte=2,coef=1.2,temps_fabrication=.3,temps_total=.8 WHERE gamme_id=$1",[f.gamme])
    expect(await copyPieceOperationsToOf(tx,{of_id:ofId,piece_technique_id:f.piece,gamme_id:f.gamme})).toBe(1)
    const {id:operationId, machine_id:machine}=(await tx.query(
      "UPDATE public.of_operations SET machine_id=(SELECT id FROM public.machines ORDER BY id LIMIT 1) WHERE of_id=$1 RETURNING id,machine_id",[ofId])).rows[0]
    await tx.query("UPDATE public.ordres_fabrication SET statut='PLANIFIE' WHERE id=$1",[ofId])
    await tx.query("INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by) VALUES($1,'OF_OPERATION','PLANNED','NORMAL',$2,$3,'Usinage de dix pièces','2024-03-08T08:00:00Z','2024-03-08T11:30:00Z',$4,$5,$5)",[randomUUID(),ofId,operationId,machine,userId])
    const discardedId=randomUUID(), discardedSlot=randomUUID(), cancelledSlot=randomUUID()
    await tx.query(`WITH archived AS (
      INSERT INTO public.of_revisions(of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,motif)
      SELECT of_id,1,'R01','OBSOLETE',snapshot,snapshot_sha256,'Révision remplacée' FROM public.of_revisions
      WHERE of_id=$1 AND statut='ACTIVE' RETURNING id
    ) INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,tp,tf_unit,qte,coef,temps_total_planned)
      SELECT $2,$1,id,1,'Ancienne opération',10,0,1,1,10 FROM archived`,[ofId,discardedId])
    await tx.query(`INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by)
      VALUES($1,'OF_OPERATION','PLANNED','NORMAL',$2,$3,'Ancien créneau','2024-03-08T13:30:00Z','2024-03-08T15:00:00Z',$4,$5,$5),
        ($6,'OF_OPERATION','CANCELLED','NORMAL',$2,$7,'Créneau annulé','2024-03-08T16:00:00Z','2024-03-08T16:30:00Z',$4,$5,$5)`,
      [discardedSlot,ofId,discardedId,machine,userId,cancelledSlot,operationId])
    await tx.query("INSERT INTO public.production_pointages(id,of_id,operation_id,machine_id,operator_user_id,time_type,activity_code,start_ts,end_ts,status,created_by,updated_by) VALUES($1,$2,$3,$4,$5,'MACHINE','PRODUCTION','2024-03-08T08:00:00Z','2024-03-08T09:00:00Z','DONE',$5,$5)",[randomUUID(),ofId,operationId,machine,userId])
    await tx.query("UPDATE public.of_operations SET temps_total_real=1 WHERE id=$1",[operationId])
    const list = (segment:"all"|"overrun") =>repoListExecutions({scopeOperatorUserId:null,query:listExecutionsQuerySchema.parse({operation_id:operationId,segment})})
    expect.soft((await list("all")).items[0]?.operation).toMatchObject({temps_total_planned:3.5,temps_total_real:1})
    expect.soft((await list("overrun")).total,"une heure de travail sur 3 h 30").toBe(0)
    const indicator=await repoExecutionIndicators(range)
    expect.soft(indicator.time.planned_hours-before.time.planned_hours).toBeCloseTo(3.5)
    expect.soft((await repoGetOfReadiness({id:ofId}))?.evidence).toMatchObject({operation_count:1,planned_event_count:1})
    expect.soft((await repoGetOrdreFabricationTree(ofId))?.root.total_ops).toBe(1)
    expect.soft((await repoGetOrdreFabrication({id:ofId,user_id:userId}))?.operations).toMatchObject([
      {id:operationId,temps_total_planned:3.5,planned_duration_minutes:210},
    ])
    const obsolete=(await tx.query("SELECT revision_id FROM public.of_operations WHERE id=$1",[discardedId])).rows[0]
    expect(await listOperations(ofId,obsolete.revision_id,tx)).toMatchObject([{id:discardedId,phase:1}])
    const worklist=await repoWorklist({machineId:null,workshopZone:null,q:f.code,machineOnly:false,includeBlocked:true})
    expect.soft(worklist.find(op=>op.operation_id===operationId)).toMatchObject({temps_total_planned:3.5})
    const dossier=await repoDossier({ofId,operationId,userId})
    expect.soft(dossier).toMatchObject({of_core:{temps_total_planned:3.5}})
    await tx.query("UPDATE public.of_operations SET phase=170 WHERE id=$1",[operationId])
    const trace=await repoHydrateNodesBatched([{type:"of_operation",id:operationId}],capabilitiesForRole(null,true))
    expect.soft(Number(Array.from(trace.values())[0]?.meta?.temps_planned)).toBe(3.5)
    expect.soft(Array.from(trace.values())[0]).toMatchObject({code:"PH170",label:expect.stringMatching(/^PH170 /),qty:null})
    const compiled=await repoLoadAsbuiltEnrichment({lotId:randomUUID(),ofIds:[ofId],blIds:[],canReadPersonalData:false})
    expect.soft(compiled.operations).toMatchObject([{operation_id:operationId,planned_minutes:210,real_minutes:60}])
    const period = {from:"2024-03-07T08:00:00Z",to:"2024-03-09T08:00:00Z",aged_wip_days:7,timezone:"Europe/Paris"}
    const shortened = await repoGetPlanningIntelligenceSnapshot(period)
    // 09:00 to 12:30 Paris includes a 15 min pause and half an hour at lunch.
    expect(shortened.capacity.filter(c=>c.planned_event?.of_id===ofId).map(c=>c.planned_minutes)).toEqual([165])
    await tx.query("UPDATE public.planning_events SET end_ts='2024-03-08T13:15:00Z' WHERE of_operation_id=$1 AND status='PLANNED'",[operationId])
    const planning=await repoGetPlanningIntelligenceSnapshot(period)
    expect.soft(planning.events.map(e=>e.event_id)).not.toContain(discardedSlot)
    expect.soft(planning.events.map(e=>e.event_id)).not.toContain(cancelledSlot)
    expect.soft(planning.capacity.filter(c=>c.planned_event?.of_id===ofId).map(c=>c.planned_minutes)).toEqual([210])
    expect.soft(planning.events.find(event=>event.operation_id===operationId)?.planned_hours).toBe(3.5)
    await tx.query("UPDATE public.of_operations SET temps_total_real=3.5 WHERE id=$1",[operationId])
    expect.soft((await list("overrun")).total,"durée exacte").toBe(0)
    await tx.query("UPDATE public.of_operations SET temps_total_real=3.51 WHERE id=$1",[operationId])
    expect((await list("overrun")).total,"dépassement avéré").toBe(1)
  } finally { read.mockRestore(); await tx.query("ROLLBACK");tx.release() }
})

it.runIf(isolated)("ne modifie et ne renumérote que les phases de la révision active",async()=>{
  const f=await seedProductionWorkbenchFixture()
  const of_id=f.ids[0], obsoleteId=randomUUID(), otherId=randomUUID()
  const tx=await pool.connect()
  let initialId:string
  try {
    await tx.query("BEGIN")
    expect(await copyPieceOperationsToOf(tx,{of_id,piece_technique_id:f.piece,gamme_id:f.gamme})).toBe(1)
    const active=(await tx.query("SELECT id,revision_id FROM public.of_operations WHERE of_id=$1",[of_id])).rows[0]
    initialId=active.id
    await tx.query(`WITH archived AS (
      INSERT INTO public.of_revisions(of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,motif)
      SELECT of_id,1,'R01','OBSOLETE',snapshot,snapshot_sha256,'Historique de test' FROM public.of_revisions
      WHERE of_id=$1 AND statut='ACTIVE' RETURNING id
    ) INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,notes)
      SELECT $2,$1,id,10,'Ancienne opération','À conserver' FROM archived`,[of_id,obsoleteId])
    await tx.query("INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation) VALUES($1,$2,$3,90,'Contrôle final')",[otherId,of_id,active.revision_id])
    await tx.query("COMMIT")
  } catch(error) {await tx.query("ROLLBACK");throw error} finally {tx.release()}

  const old=()=>pool.query("SELECT phase,notes FROM public.of_operations WHERE of_id=$1 AND id=$2",[of_id,obsoleteId])
  await expect.soft(repoUpdateOrdreFabricationOperation({of_id,op_id:obsoleteId,patch:{notes:"Ne plus utiliser"},audit:f.audit})).rejects.toMatchObject({status:409,code:"OF_REVISION_OBSOLETE"})
  expect.soft((await old()).rows).toEqual([{phase:10,notes:"À conserver"}])
  const header=await repoGetOrdreFabrication({id:of_id})
  const result=await repoReorderOfOperations({of_id,body:{expected_updated_at:header!.updated_at!,
    operations:[{op_id:otherId,phase:10},{op_id:initialId,phase:20}]},audit:f.audit})
  expect(result?.operations.map(row=>[row.id,row.phase])).toEqual([[otherId,10],[initialId,20]])
  await expect(repoReorderOfOperations({of_id,body:{expected_updated_at:header!.updated_at!,
    operations:[{op_id:initialId,phase:10},{op_id:otherId,phase:20}]},audit:f.audit})).rejects.toMatchObject({status:409,code:"CONCURRENT_MODIFICATION"})
  expect((await repoGetOrdreFabrication({id:of_id}))?.operations.map(row=>[row.id,row.phase])).toEqual([[otherId,10],[initialId,20]])
  expect((await old()).rows).toEqual([{phase:10,notes:"À conserver"}])
})
