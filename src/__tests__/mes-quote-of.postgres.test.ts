import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { repoPreparationWorkbench } from "../module/production/repository/production-preparation.repository"
import { addAchatTx } from "../module/pieces-techniques/repository/pieces-techniques.repository"
import { addAchatSchema } from "../module/pieces-techniques/validators/pieces-techniques.validators"
import { configureOfMaterial,readMaterialTx } from "../module/production/repository/of-material.repository"
import { createCustomerMaterialReceiptTx } from "../module/receptions/repository/receptions.repository"
import { repoWorklist,repoDossier,repoResolveScan } from "../module/production/repository/station.repository"
import { getOperationReadiness } from "../module/production/repository/operation-readiness.repository"
import { repoPreviewFinishOperation } from "../module/production/repository/production-execution.repository"
import { finishOperationPreviewSchema } from "../module/production/validators/production-execution.validators"
import pool from "../config/database"
import { withRealtimeOutboxTransaction as transaction } from "../shared/realtime/realtime-outbox-transaction"
import { repoCreateArticleTx } from "../module/stock/repository/stock.repository"
import { createArticleSchema } from "../module/stock/validators/stock.validators"
import { seedProductionWorkbenchFixture } from "./fixtures/production-workbench.fixture"
import { repoCreateDevis } from "../module/devis/repository/devis.repository"
import { createDevisBodySchema } from "../module/devis/validators/devis.validators"
import { MARGIN_COST_CATEGORIES } from "../module/margin-engine/domain/margin-engine"
import { repoCreateMarginInput } from "../module/margin-engine/repository/margin-engine.repository"
import { createMarginInputSchema } from "../module/margin-engine/validators/margin-engine.validators"
import { svcGetMargin } from "../module/margin-engine/services/margin-engine.service"

// The official quote and all snapshots belong exclusively to an isolated
// synthetic client. Commercial transitions are exercised in Chromium.
const stage=process.env.CERP_E2E_QUOTE_OF_STAGE
const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_COST_REVIEW_PG === "1"

describe.runIf(isolated && Boolean(stage))("Prix de revient · devis et OF de prestation",()=>{
  const audit = {user_id:0,ip:null,user_agent:"CERP E2E fictif",device_type:null,os:null,browser:null,path:"/test/prix",page_key:"test.prix",client_session_id:null}
  beforeAll(async()=>{
    const check = (await pool.query(`SELECT current_database() db, current_user AS owner,
       to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
       (SELECT id FROM public.users WHERE username='KEENAN') AS id
       FROM public.emplacements WHERE code='MP-REC-IHM'`)).rows
    expect(check).toEqual([{db:"cerp_test",owner:"cerp_e2e",disposable:true,id:expect.any(Number)}])
    audit.user_id=check[0].id
  })
  afterAll(async()=>{ await pool.end() })


  // Isolated fixture: the customer supplies the pre-machined part. Only
  // milling time is chargeable. Other categories are explicitly documented.
  async function defineScope(type:"DEVIS_LINE"|"OF",scope:string) {
    const day=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Paris"}).format(new Date())
    for(const category of MARGIN_COST_CATEGORIES) {
      if(category==="OPERATOR") continue
      await repoCreateMarginInput(createMarginInputSchema.parse({
        scope_type:type,scope_ref:scope,basis:type==="OF"?"ACTUAL":"QUOTED",input_key:"prestation-"+category,
        category,input_kind:"COST",availability:"NOT_APPLICABLE",source_type:"E2E_SERVICE_SCOPE",
        source_ref:scope,observed_at:new Date().toISOString(),definition:"Prestation fictive. Fraisage seul sur ébauche fournie par le client.",
        unit:"EUR_HT",period_start:day,period_end:day,source_reliability:"DECLARED",
        source_document_type:type,source_document_ref:scope,
      }),audit)
    }
  }

  it.runIf(stage==="DRAFT")("crée un devis de quatre pièces sur un dossier de fraisage",async()=>{
    const f=await seedProductionWorkbenchFixture({machiningOnly:true,uploadOwnPlan:true})
    const source=(await pool.query(`SELECT contact_id,adresse_facturation_id,destinataire_id,client_id
      FROM commande_client WHERE numero='CMD-2026-0001' AND client_id='901'`)).rows[0]
    expect(source.client_id).toBe("901")
    const body=createDevisBodySchema.parse({
      client_id:source.client_id,contact_id:source.contact_id,adresse_facturation_id:source.adresse_facturation_id,
      adresse_livraison_id:source.destinataire_id,statut:"BROUILLON",commentaires:"ESSAI PRIX "+f.code,
      lignes:[{article_id:f.article,piece_technique_id:f.piece,code_piece:f.code,description:"Fraisage sur ébauche client "+f.code,
        quantite:4,unite:"u",prix_unitaire_ht:100}],
    })
    const created=await repoCreateDevis(body,audit.user_id,[],{idempotency_key:randomUUID(),audit:{...audit,role:"Admin"}})
    const line=(await pool.query("SELECT id::text FROM public.devis_ligne WHERE devis_id=$1 AND article_id=$2",[created.id,f.article])).rows[0]
    expect(line?.id).toBeTruthy()
    await defineScope("DEVIS_LINE",line.id)
    const current=await svcGetMargin("DEVIS_LINE",line.id)
    expect(current.quoted.missing_inputs).toEqual([])
    expect(current.quoted.cost_total_ht).toBe("55.00")
    expect(Number(current.quoted.revenue_ht)).toBe(400)
    console.log("QUOTE_OF_FIXTURE="+created.id+"|"+f.code+"|"+line.id)
  })

  const [quoteId,code,lineId,commandId,ofId]=(process.env.CERP_E2E_QUOTE_OF_FIXTURE??"").split("|")
  async function checkOrder() {
    expect(code).toMatch(/^E2E712-[a-f0-9]{8}$/)
    const result = await pool.query(`SELECT o.id::text,o.numero,o.statut,o.client_id,cl.source_devis_ligne_id::text AS line_id,
      o.piece_technique_id,cl.piece_technique_version_id,cl.reconciliation_status
      FROM public.ordres_fabrication o JOIN public.commande_ligne cl ON cl.id=o.commande_ligne_id AND cl.commande_id=o.commande_id
      JOIN public.devis_ligne dl ON dl.id=cl.source_devis_ligne_id AND dl.code_piece=$1
      WHERE o.id=$2 AND o.commande_id=$3 AND dl.devis_id=$4 AND o.client_id='901' AND o.quantite_lancee=4`,
      [code,ofId,commandId,quoteId])
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({line_id:lineId})
    const comparison=await svcGetMargin("OF",ofId)
    expect(comparison.quoted.measurements).toMatchObject({of_quote_source:"ISSUED",quote_id:quoteId,quote_line_id:lineId})
    expect(comparison.quoted.cost_total_ht).toBe("55.00")
    return result.rows[0]
  }
  it.runIf(stage==="RAW")("rapproche le devis converti puis prépare quatre bruts appartenant au client",async()=>{
    const order=await checkOrder()
    expect(order.statut).toBe("BROUILLON")
    const suffix=code.split("-")[1].toUpperCase()
    const articleInput=createArticleSchema.parse({body:{
      designation:"Ébauche client "+suffix,article_category:"matiere",article_categories:["matiere_premiere"],family_code:"BRUTCL",
      unite:"u",stock_managed:true,lot_tracking:true,traceability:{no_certificate:true,no_heat_number:true},
      article_matiere:{barre_a_decouper:false,client_proprietaire_id:"901",reference_suffix:suffix,
        largeur_mm:"45,5",hauteur_mm:"23.75",epaisseur_mm:"12,3",longueur_brut_mm:"100,25"},
    }}).body
    const saved=await transaction(await pool.connect(),tx=>repoCreateArticleTx(tx,articleInput,audit))
    const material=(await pool.query("SELECT a.id,a.code,a.unite,m.client_proprietaire_id FROM public.articles a JOIN public.articles_matiere m ON m.article_id=a.id WHERE a.id=$1",[saved.id])).rows[0]
    expect(material).toMatchObject({unite:"u",client_proprietaire_id:"901"})
    expect((await pool.query("SELECT id FROM public.lots WHERE article_id=$1",[material.id])).rows).toHaveLength(0)
    console.log("QUOTE_MATERIAL="+material.code)
  })

  it.runIf(stage==="PRECUT")("accepte un brut unitaire sans inventer de découpe et refuse une autre phase ou un rendement différent",async()=>{
    const order=await checkOrder()
    expect(order.statut).toBe("BROUILLON")
    const wb=await repoPreparationWorkbench(Number(ofId))
    expect(wb.precut_candidate).toMatchObject({phase:10,id:expect.any(String)})
    const raw=await pool.query("SELECT id::text,designation FROM public.articles WHERE code=$1",["MP-BRUTCL-E2E-CLIENT-901-"+code.split("-")[1].toUpperCase()])
    expect(raw.rows).toHaveLength(1)
    const input={piece_technique_version_id:wb.of.version_id,article_id:raw.rows[0].id,
      type_achat:"MATIERE",designation:raw.rows[0].designation,quantite:1,quantite_pieces:1,unite_prix:"u",
      preparation_of:{id:Number(ofId),expected_updated_at:wb.of.updated_at},
      precut_operation_id:wb.precut_candidate?.id}
    async function attempt(extra:Record<string,unknown>={}) {
      const conn=await pool.connect()
      try {
        await conn.query("BEGIN")
        const {body}=addAchatSchema.parse({body:{...input,...extra}})
        const created=await addAchatTx(conn,order.piece_technique_id,{...body,total_achat_ht:0,total_achat_ttc:0},audit)
        const logs=await conn.query("SELECT user_id,details FROM public.erp_audit_logs WHERE action='pieces-techniques.purchase.precut' AND entity_id=$1",[created?.id])
        expect(logs.rows).toEqual([{user_id:audit.user_id,details:expect.objectContaining({of_id:Number(ofId),phase:10,precut_operation_id:wb.precut_candidate?.id})}])
        return (await conn.query("SELECT type_achat,phase,gamme_operation_id FROM public.pieces_techniques_achats WHERE id=$1::uuid",[created?.id])).rows[0]
      } finally {await conn.query("ROLLBACK");conn.release()}
    }
    await expect(attempt({precut_operation_id:randomUUID()})).rejects.toMatchObject({code:"PURCHASE_PRECUT_CHANGED"})
    await expect(attempt({quantite:0.5,quantite_pieces:2})).rejects.toMatchObject({code:"PURCHASE_PRECUT_UNITS"})
    await expect(attempt({unite_prix:"mm"})).rejects.toThrow()
    await expect(attempt({preparation_of:undefined})).rejects.toThrow()
    await expect(attempt({gamme_operation_id:wb.precut_candidate?.id})).rejects.toThrow()
    await expect(attempt()).resolves.toMatchObject({type_achat:"MATIERE",phase:null,gamme_operation_id:null})
  })

  it.runIf(stage==="OWNER")("interdit un achat CERP sur un brut appartenant au client, même avec une configuration antérieure",async()=>{
    await checkOrder()
    const before=await readMaterialTx(pool,Number(ofId))
    expect(before.needs).toHaveLength(1)
    const need=before.needs[0]
    expect(need.configurationProposal.requirements.ownerClientId).toBe("901")
    if (!need.id) expect(need.supplyMode).toBe("CUSTOMER")
    if (need.id && !need.reviewed) {
      expect(need.ownerConflict).toBe(true)
      expect(need.blockers.join(" ")).toContain("appartient au client")
    }
    expect(need.supplyMode).toBe("CUSTOMER")
    expect(before.purchasePreparations).toHaveLength(0)
    await expect(configureOfMaterial(Number(ofId),need.key,{expectedVersion:before.version,idempotencyKey:randomUUID(),
      configuration:{operationId:need.operationId!,debitRule:need.configurationProposal.debitRule!,supplyMode:"PURCHASE",
        requirements:{...need.configurationProposal.requirements,ownerClientId:null},allowPartial:false,supplierId:null,destinationId:null}},audit))
      .rejects.toMatchObject({code:"MATERIAL_ARTICLE_CUSTOMER_OWNED"})
    const after=await readMaterialTx(pool,Number(ofId))
    expect(after.needs.map(n=>[n.id,n.supplyMode,n.consumed,n.reserved,n.expected])).toEqual(before.needs.map(n=>[n.id,n.supplyMode,n.consumed,n.reserved,n.expected]))
  })

  it.runIf(stage==="ADMISSION")("admet une réception client standard, conserve un contrôle publié ou exigé et interdit le demi-brut",async()=>{
    await checkOrder()
    const sample=async(mode:"STANDARD"|"PLAN"|"MANUAL"|"CERT"|"PART")=>{
      const tx=await pool.connect()
      try {
        await tx.query("BEGIN")
        const need=(await tx.query("SELECT * FROM public.of_material_needs WHERE of_id=$1 AND supply_mode='CUSTOMER' AND superseded_at IS NULL",[ofId])).rows[0]
        expect(need.requirements).toMatchObject({ownerClientId:"901",certificates:[],manualChecks:[]})
        if (mode==="MANUAL") need.requirements.manualChecks=["Vérifier l’état du traitement avec la qualité"]
        if (mode==="CERT") need.requirements.certificates=["CCPU"]
        if (mode==="PLAN") {
          const plan=randomUUID()
          await tx.query(`INSERT INTO public.quality_control_plan(id,code,version,label,status,trigger_type,article_id,sampling_rule,owner_user_id,revision_reason,effective_from,created_by,updated_by)
            VALUES($1,'RF-'||$2,1,'Contrôle réception bruts client','DRAFT','RECEPTION',$3,'ALL',$4,'Essai fictif',now(),$4,$4)`,[plan,code,need.article_id,audit.user_id])
          await tx.query(`INSERT INTO public.quality_control_plan_characteristic(plan_id,characteristic_key,position,label,characteristic_type,value_kind,unit,nominal,tolerance_min,tolerance_max,precision_digits,criticality,mandatory,requires_instrument,method,acceptance_rule,sampling_rule,trigger_type)
            VALUES($1,'EP',1,'Épaisseur','DIMENSIONAL','NUMERIC','mm',12.3,-0.1,0.1,2,'MAJOR',true,false,'Pied à coulisse','12,3 ± 0,1 mm','ALL','RECEPTION')`,[plan])
          await tx.query("UPDATE public.quality_control_plan SET status='PUBLISHED',published_at=now(),published_by=$2 WHERE id=$1",[plan,audit.user_id])
        }
        const call=(await tx.query(`INSERT INTO public.of_customer_material_calls(need_id,client_id,quantity,unit,requirements,status,note,created_by,updated_by,sent_reference,sent_at)
          VALUES($1,'901',4,'u',$2::jsonb,'SENT','Simulation isolée de réception',$3,$3,'E2E',now()) RETURNING id`,[need.id,JSON.stringify(need.requirements),audit.user_id])).rows[0]
        const created=await createCustomerMaterialReceiptTx(tx,{traceability:{no_certificate:true,no_heat_number:true},callId:call.id,
          clientId:"901",articleId:need.article_id,designation:"Quatre ébauches",quantity:mode==="PART"?1.5:4,unit:"u",
          date:new Date().toISOString().slice(0,10),reference:code+"-BL-"+mode,note:"Réception isolée de quatre bruts"},audit)
        return (await tx.query(`SELECT l.lot_status,rl.receipt_quality_required, a.quantity::float8 AS quantity,a.unit,
          l.material_properties->'received_unit_profile' AS profile
          FROM public.lots l JOIN public.reception_fournisseur_lignes rl ON rl.lot_id=l.id
          LEFT JOIN public.consumable_receipt_admissions a ON a.receipt_line_id=rl.id AND a.lot_id=l.id WHERE l.id=$1`,[created.lotId])).rows[0]
      } finally {await tx.query("ROLLBACK");tx.release()}
    }
    for (const mode of ["PLAN","MANUAL","CERT"] as const) {
      expect(await sample(mode)).toMatchObject({lot_status:"EN_ATTENTE",receipt_quality_required:true,quantity:null,profile:null})
    }
    expect(await sample("STANDARD")).toMatchObject({lot_status:"LIBERE",receipt_quality_required:false,quantity:4,unit:"u",profile:{largeur_mm:45.5,epaisseur_mm:12.3,longueur_mm:100.25}})
    await expect(sample("PART")).rejects.toMatchObject({code:"MATERIAL_PRECUT_WHOLE_UNITS"})
  })

  it.runIf(stage==="INSPECTION")("signale la fiche antérieure lorsqu’une décision a invalidé son empreinte",async()=>{
    await checkOrder()
    const before=await repoPreparationWorkbench(Number(ofId))
    expect(before.sheet).toBeNull()
    expect(before.inspection_outdated).toBe(true)
    expect(before.of.technical_preparation?.self_inspection_sheet_id).toBeFalsy()
  })

  it.runIf(stage==="RUNNING")("refuse de terminer un fraisage de bruts en stock sans débit réel", async()=>{
    const order=await checkOrder()
    expect(order.statut).toBe("EN_COURS")
    const pointages=(await pool.query(`SELECT p.operation_id FROM public.production_pointages p
      JOIN public.of_operations op ON op.id=p.operation_id AND op.of_id=p.of_id
      WHERE p.of_id=$1 AND p.operator_user_id=$2 AND p.status='RUNNING' AND op.phase=10
        AND p.activity_code='PRODUCTION'`,[ofId,audit.user_id])).rows
    expect(pointages).toHaveLength(1)
    const operation_id=pointages[0].operation_id
    const phase=await getOperationReadiness(Number(ofId))
    expect.soft(phase.enabled && phase.operations[0]).toMatchObject({precutUnits:true,cuttingOperation:false,availableQuantity:4,processedQuantity:0})
    const cut=await repoWorklist({machineId:null,workshopZone:null,q:order.numero,machineOnly:false,materialOnly:true,includeBlocked:true})
    expect.soft(cut.some(item=>String(item.operation_id)===operation_id)).toBe(false)
    expect.soft((await repoResolveScan(order.numero,true))?.operation_id).toBeNull()
    expect.soft((await repoResolveScan(order.numero,false))?.operation_id).toBe(operation_id)
    const dossier=await repoDossier({ofId:Number(ofId),operationId:operation_id,userId:audit.user_id})
    expect.soft(dossier?.of_core).toMatchObject({precut_units:true})
    const preview=(qty_good:number) => repoPreviewFinishOperation({
      body: finishOperationPreviewSchema.parse({body:{of_id:Number(ofId),operation_id,qty_good,complete_operation:true}}).body,
      operatorUserId:audit.user_id,
    })
    await expect(preview(4)).rejects.toMatchObject({code:"MATERIAL_DEBIT_REQUIRED"})
    await expect(preview(0)).rejects.toMatchObject({code:"PRECUT_MATERIAL_INCOMPLETE"})
  })

  it.runIf(stage==="DEBITED")("relit les deux débits partiels et distingue l’en-cours de la fin d’OF", async()=>{
    const order=await checkOrder()
    expect(order.statut).toBe("EN_COURS")
    const results=await pool.query(`SELECT d.id,d.declaration_id,q.pointage_id,q.qty_good::integer AS good,
      q.qty_scrap::integer AS scrap,p.status
      FROM public.production_material_debits d
      JOIN public.production_quantity_declarations q ON d.declaration_id=q.id
      JOIN public.production_pointages p ON p.of_id=d.of_id AND q.pointage_id=p.id
      WHERE d.of_id=$1 AND p.operator_user_id=$2`,[ofId,audit.user_id])
    expect(results.rows).toHaveLength(2)
    expect(new Set(results.rows.map(r=>r.pointage_id)).size).toBe(1)
    for(const row of results.rows) expect(row).toMatchObject({good:2,scrap:0,status:"RUNNING"})
    const phase=await getOperationReadiness(Number(ofId))
    expect(phase.enabled && phase.operations[0]).toMatchObject({precutUnits:true,cuttingOperation:false,availableQuantity:0,processedQuantity:4})
    await defineScope("OF",ofId)
    const review=await svcGetMargin("OF",ofId)
    expect(review.actual.cost_total_ht).toBeNull()
    expect(review.actual.gross_margin_ht).toBeNull()
    expect(review.actual.missing_inputs).toContainEqual(expect.objectContaining({code:"OF_TIME_OPEN"}))
    expect(review.variances.actual_vs_quoted?.available).toBe(false)
    console.log("OF_OPEN",JSON.stringify(review.actual.measurements))
  })

  it.runIf(stage==="AFTER")("rapproche le devis émis et le temps du seul pointage de prestation après solde",async()=>{
    const order=await checkOrder()
    expect(["TERMINE","CLOTURE"]).toContain(order.statut)
    const real=(await pool.query(`SELECT op.status, op.temps_total_real::numeric AS hours,
      round(op.temps_total_real*op.hourly_rate_applied,2)::text AS cost,
      round(op.temps_total_real*op.hourly_rate_applied-55,2)::text AS variance,
      (SELECT count(*)::int FROM public.production_pointages p WHERE p.operation_id=op.id AND p.status='DONE') AS done,
      (SELECT count(*)::int FROM public.production_material_debits d WHERE d.of_id=op.of_id) AS debits
      FROM public.of_operations op WHERE op.of_id=$1 AND op.phase=10 AND op.status='DONE'`,[ofId])).rows
    expect(real).toHaveLength(1)
    expect(real[0]).toMatchObject({done:1,debits:2})
    const review=await svcGetMargin("OF",ofId)
    expect(review.actual.measurements).toMatchObject({open_time_count:0,unreconciled_time_count:0,invalid_receipt_count:0})
    expect(Number(review.actual.measurements.received_qty_ok)).toBe(4)
    expect(Number(review.actual.measurements.good_quantity)).toBe(4)
    expect(review.actual.cost_total_ht).toBe(real[0].cost)
    expect(review.variances.actual_vs_quoted).toMatchObject({available:true,cost_ht:real[0].variance})
    console.log("OF_CLOSED",JSON.stringify({order:order.numero,quoted:review.quoted.cost_total_ht,
      actual:review.actual.cost_total_ht,elapsed:real[0].hours,delta:review.variances.actual_vs_quoted?.cost_ht}))
  })
})
