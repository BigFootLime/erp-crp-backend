import { createHash, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import pool from "../config/database"
import { withRealtimeOutboxTransaction as transaction } from "../shared/realtime/realtime-outbox-transaction"
import * as audits from "../module/audit-logs/repository/audit-logs.repository"
import * as repo from "../module/margin-engine/repository/margin-engine.repository"
import { svcGetMargin, svcCreateMarginSnapshot, svcListMarginSnapshots } from "../module/margin-engine/services/margin-engine.service"

// Dedicated disposable SOL-05 stack after the full order -> invoice recipe.
// All mutations are confined to newly generated, synthetic OFs.
const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_COST_REVIEW_PG === "1"

describe.runIf(isolated)("Prix de revient · cohérence entre pointage et arrêté",()=>{
  const audit = {user_id:0,ip:null,user_agent:"CERP E2E fictif",device_type:null,os:null,browser:null,path:"/test/prix",page_key:"test.prix",client_session_id:null}
  const ref = () => "PR-" + randomUUID().slice(0,8).toUpperCase()
  beforeAll(async()=>{
    const check = (await pool.query(`SELECT current_database() db, current_user AS owner,
       to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
       (SELECT id FROM public.users WHERE username='KEENAN') AS id
       FROM public.emplacements WHERE code='MP-REC-IHM'`)).rows
    expect(check).toEqual([{db:"cerp_test",owner:"cerp_e2e",disposable:true,id:expect.any(Number)}])
    audit.user_id=check[0].id
  })
  afterAll(async()=>{ await pool.end() })

  async function createOrder() {
    const snapshot=JSON.stringify({preparation_evidence:{purchases:[]}})
    const hash=createHash("sha256").update(snapshot).digest("hex")
    const number="OF-"+ref(), affair="AFF-"+ref()
    const {id,operationId,worker}=await transaction(await pool.connect(),async tx=>{
      const customerOrder=(await tx.query("INSERT INTO public.affaire(reference,statut) VALUES($1,'OUVERTE') RETURNING id",[affair])).rows[0].id
      const of=(await tx.query(`INSERT INTO public.ordres_fabrication(numero,piece_technique_id,piece_technique_version_id,affaire_id,quantite_lancee,statut,technical_snapshot,
          technical_snapshot_sha256,technical_snapshot_at,technical_readiness,notes,created_by,updated_by)
        SELECT $1,piece_technique_id,piece_technique_version_id,$2,1,'EN_COURS',$3::jsonb,$4,now(),'VALIDATED','Prix fictifs',$5,$5
        FROM public.ordres_fabrication WHERE numero='OF-2026-000001' RETURNING id::int,piece_technique_version_id`,
        [number,customerOrder,snapshot,hash,audit.user_id])).rows[0]
      await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2,$3::jsonb,$4,$5)`,
        [of.id,of.piece_technique_version_id,snapshot,hash,audit.user_id])
      const revision=(await tx.query(`INSERT INTO public.of_revisions(of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,motif,author_user_id)
        VALUES($1,1,'R01','ACTIVE',$2::jsonb,$3,'Fictif',$4) RETURNING id`,[of.id,snapshot,hash,audit.user_id])).rows[0].id
      const op=(await tx.query(`INSERT INTO public.of_operations(of_id,revision_id,phase,designation,status,temps_total_real,hourly_rate_applied)
          VALUES($1,$2,10,'Fraisage fictif','TODO',0,40) RETURNING id`,[of.id,revision])).rows[0]
      const actor=(await tx.query("INSERT INTO public.users(username,password,status) VALUES($1,'!','Inactive') RETURNING id",["E2E-"+ref()])).rows[0]
      return {id:String(of.id),operationId:String(op.id),worker:Number(actor.id)}
    })
    async function recordHour(hour:number) {
      await transaction(await pool.connect(),async tx=>{
        await tx.query(`INSERT INTO public.production_pointages
          (of_id,operation_id,operator_user_id,time_type,start_ts,end_ts,status,activity_code,created_by,updated_by)
          VALUES($1,$2,$3,'OPERATEUR',current_timestamp-interval '4 hours'+$4::int*interval '1 hour',
          current_timestamp-interval '3 hours'+$4::int*interval '1 hour','DONE','PRODUCTION',$3,$3)`,[id,operationId,worker,hour])
        const result=await tx.query("SELECT public.fn_production_recompute_operation_real_time($1::uuid) AS hours",[operationId])
        expect(Number(result.rows[0].hours)).toBe(hour+1)
      })
    }
    await recordHour(0)
    const addHour=()=>recordHour(1)
    return {id,number,addHour,operationId,worker}
  }

  it("compare les quatre bases sur le même état si une heure est imputée entre deux lectures",async()=>{
    const {id,addHour} = await createOrder()
    const original = repo.repoBuildCalculationInput
    let written!:()=>void
    const next = new Promise<void>(resolve=>{written=resolve})
    const afterStandard = vi.spyOn(repo,"repoBuildCalculationInput").mockImplementation(async (...args)=>{
      if(args[1]==="ACTUAL") await next
      const result=await original(...args)
      if(args[1]==="STANDARD"){
        try { await addHour() } finally { written() }
      }
      return result
    })
    const comparison=await svcGetMargin("OF",id).finally(()=>afterStandard.mockRestore())
    expect(Number(comparison.standard.measurements.actual_hours)).toBe(1)
    expect(Number(comparison.actual.measurements.actual_hours)).toBe(1)
    expect(Number(comparison.actual.partial_cost_total_ht)).toBe(40)
    const refreshed=await svcGetMargin("OF",id)
    expect(Number(refreshed.actual.measurements.actual_hours)).toBe(2)
    expect(Number(refreshed.actual.partial_cost_total_ht)).toBe(80)
    expect(refreshed.actual.cost_total_ht).toBeNull()
  })

  it("date le recalcul au début de la lecture et conserve son état après un pointage concurrent",async()=>{
    const {id,addHour}=await createOrder()
    const original=repo.repoLoadScopeIdentity
    const interleave=vi.spyOn(repo,"repoLoadScopeIdentity").mockImplementationOnce(async(...args)=>{
      const result=await original(...args)
      await addHour()
      return result
    })
    const saved=await svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit).finally(()=>interleave.mockRestore())
    const proof=(await pool.query(`SELECT r.result_snapshot AS result, r.created_at < op.updated_at AS earlier
       FROM margin_recalculations r JOIN of_operations op ON op.of_id=$2
       WHERE r.id=$1 AND r.scope_type='OF' AND r.scope_ref=$2::bigint::text`,[saved.id,id])).rows[0]
    expect(Number(proof.result.measurements.actual_hours)).toBe(1)
    expect(Number(proof.result.partial_cost_total_ht)).toBe(40)
    expect(proof.earlier).toBe(true)
    await expect(svcGetMargin("OF",id,"2000-12-31")).rejects.toMatchObject({code:"MARGIN_HISTORICAL_RECALCULATION_FORBIDDEN"})
    await expect(svcCreateMarginSnapshot("OF",id,"ACTUAL","2000-12-31",audit)).rejects.toMatchObject({code:"MARGIN_HISTORICAL_RECALCULATION_FORBIDDEN"})
  })

  it("affiche les pointages à terminer et isole les pièces déjà en stock du coût en cours",async()=>{
    const {id,operationId,worker}=await createOrder()
    await pool.query(`INSERT INTO public.production_pointages
      (of_id,operation_id,operator_user_id,time_type,start_ts,status,activity_code,created_by,updated_by)
      VALUES($1,$2,$3,'OPERATEUR',now(),'RUNNING','PRODUCTION',$3,$3)`,[id,operationId,worker])
    const current=(await svcGetMargin("OF",id)).actual
    await pool.query("UPDATE public.production_pointages SET status='CANCELLED',end_ts=now() WHERE operation_id=$1 AND status='RUNNING'",[operationId])
    expect(current.measurements).toMatchObject({of_state:"EN_COURS",open_time_count:1,received_qty_ok:"0",invalid_receipt_count:0,unreconciled_time_count:0})
    expect(Number(current.partial_cost_total_ht)).toBe(40)
    expect(current.cost_total_ht).toBeNull()
    const reference=await pool.query("SELECT id FROM public.ordres_fabrication WHERE numero='OF-2026-000001'")
    const sold=await svcGetMargin("OF",String(reference.rows[0].id))
    expect(sold.actual.measurements).toMatchObject({of_state:"TERMINE",open_time_count:0,invalid_receipt_count:0})
    expect(Number(sold.actual.measurements.received_qty_ok)).toBe(1)
    await pool.query("UPDATE public.of_operations SET temps_total_real=0 WHERE id=$1",[operationId])
    expect((await svcGetMargin("OF",id)).actual.measurements.unreconciled_time_count).toBe(1)
  })

  it("refuse un aperçu périmé, supporte le double clic et retrouve la situation d’origine par date",async()=>{
    const {id,addHour}=await createOrder()
    const before=(await svcGetMargin("OF",id)).actual
    const key={idempotency_key:randomUUID(),expected_calculation_hash:before.calculation_hash}
    const save=()=>svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit,key)
    const [one,two]=await Promise.all([save(),save()])
    expect(two.id).toBe(one.id)
    expect(two).toMatchObject({scope_type:"OF",scope_ref:id,basis:"ACTUAL",as_of:before.as_of,
      formula_version:before.formula_version,calculation_hash:before.calculation_hash,created_by:audit.user_id})
    expect(one).toEqual(two)
    await addHour()
    expect((await save()).id).toBe(one.id)
    await expect(svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit,{...key,idempotency_key:randomUUID()}))
      .rejects.toMatchObject({code:"MARGIN_CALCULATION_CHANGED"})
    const after=(await svcGetMargin("OF",id)).actual
    await expect(svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit,{...key,expected_calculation_hash:after.calculation_hash}))
      .rejects.toMatchObject({code:"MARGIN_REVIEW_CONFLICT"})
    const timeline=await svcListMarginSnapshots("OF",id,{view:"review",basis:"ACTUAL",as_of:before.as_of})
    expect(timeline).toHaveLength(1)
    expect(timeline[0]).toMatchObject({id:one.id,as_of:before.as_of,calculation_hash:before.calculation_hash,
      review:{partial_cost_total_ht:before.partial_cost_total_ht,cost_total_ht:null,measurements:{of_state:"EN_COURS"}}})
    expect(timeline[0]).not.toHaveProperty("input_snapshot")
    expect(timeline[0]).not.toHaveProperty("result_snapshot")
    expect(await svcListMarginSnapshots("OF",id,{view:"review",basis:"ACTUAL",as_of:"2000-12-31"})).toHaveLength(0)
    expect(Number(after.partial_cost_total_ht)).toBe(80)
  })

  it("annule le relevé si l’audit refuse l’écriture",async()=>{
    const {id}=await createOrder()
    const {actual}=await svcGetMargin("OF",id)
    const key={idempotency_key:randomUUID(),expected_calculation_hash:actual.calculation_hash}
    const auditFailure=vi.spyOn(audits,"repoInsertAuditLog").mockRejectedValueOnce(new Error("audit de recette interrompu"))
    try {
      await expect(svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit,key)).rejects.toThrow("audit de recette interrompu")
    } finally { auditFailure.mockRestore() }
    const proof=await pool.query("SELECT id FROM margin_recalculations WHERE id=$1 OR (scope_type='OF' AND scope_ref=$2)",[key.idempotency_key,id])
    expect(proof.rows).toHaveLength(0)
    const stored=await svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,audit,key)
    expect(stored.id).toBe(key.idempotency_key)
    await expect(svcCreateMarginSnapshot("OF",id,"ACTUAL",undefined,{...audit,user_id:audit.user_id+1},key))
      .rejects.toMatchObject({code:"MARGIN_REVIEW_CONFLICT"})
  })

  it.runIf(process.env.CERP_E2E_COST_WEB==="1")("prépare un relevé en cours pour Chromium",async()=>{
    const source=await createOrder()
    const {actual}=await svcGetMargin("OF",source.id)
    expect(Number(actual.partial_cost_total_ht)).toBe(40)
    expect(actual.cost_total_ht).toBeNull()
    expect(Number(actual.measurements.unreconciled_time_count)).toBe(0)
    console.log("OF_COST_FIXTURE="+source.id+"|"+source.number)
  })
})
