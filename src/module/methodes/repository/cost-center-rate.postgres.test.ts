import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import db from "../../../config/database"
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture"
import { copyPieceOperationsToOf } from "../../production/domain/of-generation"
import { PLANNED_OPERATION_DURATION_MINUTES_SQL } from "../../production/domain/planned-operation-duration"
import { ofMarginOperationSourcesSql, OF_MARGIN_MEASUREMENTS_SQL } from "../../margin-engine/repository/of-margin-sources.sql"
import { repoApplyReferenceChangeSet, repoCreateReferenceChangeSet, repoDecideReferenceChangeSet, repoPreviewReferenceChanges } from "../../reference-data/repository/reference-data.repository"
import { repoAddCostCenterRate, repoCreateCostCenter, repoListCostCenterRates, repoResolveCostCenterRate } from "./methodes.repository"

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1"
  && /^postgres(?:ql)?:\/\/[^/]+@(?:127\.0\.0\.1|localhost):\d+\/cerp_test(?:\?|$)/.test(process.env.DATABASE_URL ?? "")

const audit = (user_id:number) => ({
  user_id, role: "Directeur", ip: "127.0.0.1", user_agent:"vitest", device_type:"desktop", os:"test",
  browser:"test", path:"/api/v1/methodes/centres-frais", page_key:"methodes-centres-frais",client_session_id:null,
})

const rate = (date_effet:string, taux_horaire=47.1256) => ({
  date_effet, taux_horaire, devise:"EUR", source:"Recette locale de la gamme",
})

describe.skipIf(!isolated)("Tarifs successifs avec les index et clés étrangères de CERP",()=>{
  let actor=0, reviewer=0
  beforeAll(async()=>{
    const users=await db.query("SELECT id, username FROM public.users WHERE username IN ('KEENAN','E2E_PURCHASING')")
    actor=Number(users.rows.find(user=>user.username==="KEENAN")?.id)
    reviewer=Number(users.rows.find(user=>user.username==="E2E_PURCHASING")?.id)
    expect(actor).toBeGreaterThan(0)
    expect(reviewer).toBeGreaterThan(0)
  })
  afterAll(()=>db.end())
  async function center() {
    const code="REC-CF-"+randomUUID().slice(0,8).toUpperCase()
    return (await repoCreateCostCenter({code,designation:"Machine fictive "+code},audit(actor))).id
  }
  it("ferme la veille puis relie chaque successeur sans modifier les montants",async()=>{
    const id=await center()
    const [old]=await repoAddCostCenterRate(id,rate("2024-01-01",40),audit(actor))
    const [middle]=await repoAddCostCenterRate(id,rate("2024-03-01"),audit(actor))
    const rows=await repoAddCostCenterRate(id,rate("2099-01-01",49.88),audit(actor))
    expect(rows).toHaveLength(3)
    expect(rows[2]).toMatchObject({id:old.id,date_fin:"2024-02-29",taux_horaire:40,superseded_by:middle.id})
    expect(rows[1]).toMatchObject({id:middle.id,taux_horaire:47.1256, date_fin:"2098-12-31",en_vigueur:true,superseded_by:rows[0].id})
    expect(rows[0]).toMatchObject({taux_horaire:49.88,en_vigueur:false,date_fin:null,superseded_by:null})
    expect(await repoResolveCostCenterRate(db,id,"2024-02-29")).toMatchObject({id:old.id})
    expect(await repoResolveCostCenterRate(db,id,"2024-03-01")).toMatchObject({id:middle.id})
    expect(await repoResolveCostCenterRate(db,id,"2099-01-01")).toMatchObject({id:rows[0].id})
  })
  it("laisse ouvert le tarif précédent si la clé étrangère empêche l’insertion",async()=>{
    const id=await center()
    const original=await repoAddCostCenterRate(id,rate("2024-01-01",40),audit(actor))
    await expect(repoAddCostCenterRate(id,rate("2024-04-01"),audit(-42))).rejects.toMatchObject({code:"23503"})
    expect(await repoListCostCenterRates(id)).toEqual(original)
    await expect(repoAddCostCenterRate(id,{...rate("2024-05-01"),devise:"USD"},audit(actor))).rejects.toMatchObject({status:409})
    expect(await repoListCostCenterRates(id)).toEqual(original)
  })
  it("sérialise deux décisions simultanées pour le même jour",async()=>{
    const id=await center()
    await repoAddCostCenterRate(id,rate("2026-03-01",45),audit(actor))
    const updates=await Promise.allSettled([42,43].map(n=>repoAddCostCenterRate(id,rate("2026-08-01",n),audit(actor))))
    expect(updates.filter(result=>result.status==="fulfilled")).toHaveLength(1)
    expect(updates.find(result=>result.status==="rejected")).toMatchObject({reason:{status:409,code:"RATE_DATE_NOT_AFTER_CURRENT"}})
    const rows=await repoListCostCenterRates(id)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({date_fin:"2026-07-31",superseded_by:rows[0].id})
  })

  it("transmet le taux exact du centre et le réglage de la gamme au lot de dix pièces", async () => {
    const f = await seedProductionWorkbenchFixture()
    const tx=await db.connect()
    try {
      await tx.query("BEGIN")
      const ofId=f.ids[0]
      await tx.query("UPDATE public.ordres_fabrication SET quantite_lancee=10 WHERE id=$1",[ofId])
      const costCenter=await tx.query("UPDATE public.production_cost_center_rates SET taux_horaire=42.0125 WHERE cf_id=$1 RETURNING id",[f.cf])
      expect(costCenter.rowCount).toBe(1)
      await tx.query(`UPDATE public.pieces_techniques_operations SET tp=.5,tf_unit=.125,qte=2,coef=1.2,
        taux_horaire=42.0125,cf_rate_id=$2,taux_horaire_source='CENTRE_FRAIS',taux_horaire_effective_at=CURRENT_DATE,
        temps_fabrication=.3,temps_total=.8,cout_mo=33.61 WHERE gamme_id=$1`,[f.gamme,costCenter.rows[0].id])
      expect(await copyPieceOperationsToOf(tx,{of_id:ofId,piece_technique_id:f.piece,gamme_id:f.gamme})).toBe(1)
      const [op]=(await tx.query(`SELECT op.hourly_rate_applied::text rate,op.cf_rate_id,op.temps_total_planned,
        ${PLANNED_OPERATION_DURATION_MINUTES_SQL} AS planned_minutes
        FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id WHERE op.of_id=$1`,[ofId])).rows
      expect(op).toMatchObject({rate:"42.0125",cf_rate_id:costCenter.rows[0].id,planned_minutes:210})
      expect(Number(op.temps_total_planned)).toBe(.8)
      const [cost]=(await tx.query(ofMarginOperationSourcesSql("STANDARD"),[ofId])).rows
      expect(cost.amount_ht).toBe("147.043750")
      const [measures]=(await tx.query(OF_MARGIN_MEASUREMENTS_SQL,[ofId])).rows
      expect(Number(measures.planned_hours)).toBe(3.5)
      await tx.query("UPDATE public.pieces_techniques_operations SET taux_horaire=45.01 WHERE gamme_id=$1",[f.gamme])
      expect((await tx.query(ofMarginOperationSourcesSql("STANDARD"),[ofId])).rows[0].amount_ht).toBe(cost.amount_ht)
    } finally { await tx.query("ROLLBACK");tx.release() }
  })

  function decision(id:string, effective_from:string, effective_to:string|null=null) {
    return {
      idempotency_key:randomUUID(), effective_from, effective_to, source:"Projet fictif CERP",
      reason:"Vérification du circuit de validation", reliability:"VERIFIED" as const,
      changes:[{dataset_code:"HOURLY_RATES" as const, record_key:id, value:{amount:52.375,currency:"EUR"}}],
    }
  }

  it.each([false,true])("applique une proposition approuvée avec ou sans premier tarif (%s)",async(previous)=>{
    const id=await center()
    if(previous)await repoAddCostCenterRate(id,rate("2023-01-01",38),audit(actor))
    const today=new Date().toISOString().slice(0,10)
    const {change_set}=await repoCreateReferenceChangeSet(decision(id,today),audit(actor))
    await repoDecideReferenceChangeSet(change_set.id,{decision:"APPROVE",idempotency_key:randomUUID(),reason:"Proposition vérifiée"},audit(reviewer))
    const key=randomUUID()
    expect(await repoApplyReferenceChangeSet(change_set.id,key,audit(reviewer))).toMatchObject({replayed:false,change_set:{status:"APPLIED"}})
    expect(await repoApplyReferenceChangeSet(change_set.id,key,audit(reviewer))).toMatchObject({replayed:true})
    const rows=await repoListCostCenterRates(id)
    expect(rows).toHaveLength(previous?2:1)
    expect(rows[0]).toMatchObject({taux_horaire:52.375,en_vigueur:true})
    if(previous)expect(rows[1]).toMatchObject({taux_horaire:38,en_vigueur:false,superseded_by:rows[0].id})
  })

  it("empêche de chevaucher un tarif à fin définie, y compris à la prévisualisation",async()=>{
    const id=await center()
    await db.query("INSERT INTO public.production_cost_center_rates(cf_id,taux_horaire,devise,date_effet,date_fin,source) VALUES($1, 45, 'EUR', '2026-01-01', '2099-08-31', 'Recette CERP')",[id])
    await expect(repoPreviewReferenceChanges(decision(id,"2099-08-31"))).rejects.toMatchObject({status:409})
    await expect(repoAddCostCenterRate(id,rate("2099-04-01"),audit(actor))).rejects.toMatchObject({status:409})
    const rows=await repoAddCostCenterRate(id,rate("2099-09-01"),audit(actor))
    expect(rows[1]).toMatchObject({date_fin:"2099-08-31",superseded_by:null})
  })
})
