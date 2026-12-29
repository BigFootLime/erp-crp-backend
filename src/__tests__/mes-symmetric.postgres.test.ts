import { randomUUID } from "node:crypto"
import { afterAll, expect, it } from "vitest"
import pool from "../config/database"
import { createCuttingFixture, transaction } from "./fixtures/cutting-yield.fixture"
import { confirmOfScheduleTx } from "../module/planning/repository/planning-confirmation.repository"
import { confirmOfMaterial } from "../module/production/repository/of-material-confirmation.repository"
import { materialDebitSchema } from "../module/production/validators/of-material.validators"
import { debitOfMaterial } from "../module/production/repository/of-material-debit.repository"
import { readMaterialTx } from "../module/production/repository/of-material.repository"
import { seedProductionWorkbenchFixture } from "./fixtures/production-workbench.fixture"
import { copyPieceOperationsToOf, loadApplicableTechnicalSnapshot } from "../module/production/domain/of-generation"
import { repoGetSymmetricOfSplit, repoReleaseSymmetricOfSplit } from "../module/production/repository/symmetric-of-split.repository"
import { readOperationReadinessTx } from "../module/production/repository/operation-readiness.repository"
import { repoListOrdresFabrication,repoUpdateOrdreFabrication } from "../module/production/repository/production.repository"
import { listOfQuerySchema } from "../module/production/validators/production.validators"
import { repoStartExecution,repoFinishOperation,repoPreviewFinishOperation } from "../module/production/repository/production-execution.repository"
import { finishOperationPreviewSchema } from "../module/production/validators/production-execution.validators"
import { svcGetTraceabilityChain } from "../module/traceability/services/traceability-360.service"

const stage=process.env.CERP_E2E_SPLIT_STAGE
afterAll(async()=>{if(stage)await pool.end()})

// Run only around e2e/mes-symmetric.spec.ts on the disposable SOL-05 stack.
// The common operation and the two finishing routes are synthetic. Binding,
// uploading the completed sheet and confirming separation happen through CERP.
it.runIf(!!stage)("prépare et contrôle la paire gauche/droite de recette",async()=>{
  const url = new URL(process.env.DATABASE_URL!)
  expect([process.env.CERP_E2E_ISOLATED,process.env.CERP_E2E_MANAGED_STACK,process.env.CERP_E2E_EMAIL_SINK]).toEqual(["1","1","1"])
  expect([url.protocol,url.hostname,url.username,url.pathname,url.search,url.hash]).toEqual(["postgresql:","127.0.0.1","cerp_e2e","/cerp_test","",""])
  expect(url.port).toBe(process.env.CERP_E2E_DB_PORT)
  expect(Number(url.port)).toBeGreaterThan(1024)
  const actor=(await pool.query(`SELECT id,role FROM public.users WHERE username='KEENAN' AND is_superadmin
    AND current_database()='cerp_test' AND current_user='cerp_e2e' AND to_regclass('public.cerp_local_dev_seeded') IS NULL`)).rows[0]
  expect(actor).toBeDefined()

  if(stage==="SETUP"){
    const pairedCommonNumber="E2E-PAIRE-COMMUN-"+randomUUID().slice(0,8).toUpperCase()
    const cut=await createCuttingFixture(pool,{assignedResources:true,directReceipt:true,pairedCommonNumber})
    const {f:source,request}=await cut.prepare(10,10,1)
    await confirmOfMaterial(source.ofId,request,cut.audit,true)
    const rows:string[]=[String(source.ofId),pairedCommonNumber]
    for(const side of ["GAUCHE","DROITE"]){
      const f=await seedProductionWorkbenchFixture()
      const tx=await pool.connect()
      try{
        await tx.query("BEGIN")
        const number="E2E-PAIRE-"+side+"-"+f.code.split("-").pop()!.toUpperCase()
        await tx.query("DELETE FROM public.pieces_techniques_achats WHERE piece_technique_version_id=$1 AND type_achat='MATIERE'",[f.version])
        const technical=await loadApplicableTechnicalSnapshot(tx,f.piece)
        const snapshot=JSON.stringify(technical.snapshot)
        const id=Number((await tx.query(`INSERT INTO public.ordres_fabrication
          (numero,client_id,article_id,piece_technique_id,piece_technique_version_id,quantite_lancee,statut,created_by,updated_by,
          technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,technical_readiness)
          VALUES($1,'901',$2,$3,$4,10,'BROUILLON',$5,$5,$6,$7,now(),'VALIDATED') RETURNING id`,
          [number,f.article,f.piece,f.version,actor.id,snapshot,technical.sha256])).rows[0].id)
        await tx.query("INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2,$3,$4,$5)",[id,f.version,snapshot,technical.sha256,actor.id])
        expect(await copyPieceOperationsToOf(tx,{of_id:id,piece_technique_id:f.piece,gamme_id:f.gamme})).toBe(1)
        await tx.query("COMMIT")
        rows.push(String(id),number)
      }catch(error){await tx.query("ROLLBACK");throw error}finally{tx.release()}
    }
    console.info("SYMMETRIC_FIXTURE="+rows.join("|"))
    return
  }
  expect(["FINISHED","AUDIT","WAITING","CLOSED"]).toContain(stage)
  const [common,noCommon,left,noLeft,right,noRight]=(process.env.CERP_E2E_SPLIT_FIXTURE??"").split("|")
  const id=Number(common)
  const expected=[[id,noCommon],[Number(left),noLeft],[Number(right),noRight]]
  const orders=(await pool.query(`SELECT o.id::int,o.numero FROM public.ordres_fabrication o
    JOIN public.pieces_techniques p ON p.id=o.piece_technique_id
    WHERE o.id=ANY($1::bigint[]) AND o.numero LIKE 'E2E-PAIRE-%' AND o.client_id='901'
      AND (p.code_piece LIKE 'E2E712-%' OR p.code_piece LIKE 'PT-REC-CQ-%') AND o.quantite_lancee=10 ORDER BY o.id`,[[id,Number(left),Number(right)]])).rows
  expect(orders.map(o=>[o.id,o.numero])).toEqual(expected)
  const {split}=await repoGetSymmetricOfSplit(id)
  expect(split?.members.map(m=>[m.of_id,m.number])).toEqual(expected)
  const graph=(seed:string,asOf?:string)=>svcGetTraceabilityChain({
    actorId:actor.id,role:actor.role,moduleGranted:true,seed:{type:"of",id:seed},maxDepth:1,asOf,
  })
  const bound=(await pool.query("SELECT (created_at+interval '1 ms')::text AS bound FROM public.of_symmetric_splits WHERE id=$1",[split!.id])).rows[0].bound
  const planned=await graph(common,bound)
  for(const [member,relation] of [[left,"PAIRED_LEFT"],[right,"PAIRED_RIGHT"]]){
    expect.soft(planned.edges).toContainEqual(expect.objectContaining({relation,source:planned.seed.node_id,target:"of:"+member,qty:null,proof_level:"proven"}))
  }
  expect.soft(planned.edges.some(edge=>String(edge.relation).startsWith("SEPARATED_"))).toBe(false)
  const audit={user_id:actor.id,user_role:actor.role,ip:null,user_agent:"CERP E2E",device_type:null,os:null,browser:null,path:"/production",page_key:"production",client_session_id:null}
  const op=split!.members[0].operation_id!
  const listCommon=async()=>{
    const page=await repoListOrdresFabrication(listOfQuerySchema.parse({q:noCommon}))
    expect(page.items.map(row=>row.id)).toEqual([id])
    return page.items[0]
  }
  if(stage==="WAITING"){
    expect(split?.released_quantity).toBeNull()
    expect.soft(await listCommon()).toMatchObject({flow_stage:"ACTIVE"})
    if((await listCommon()).statut==="EN_COURS")
      expect((await repoUpdateOrdreFabrication({id,patch:{statut:"TERMINE"},audit}))?.statut).toBe("TERMINE")
    await expect(repoUpdateOrdreFabrication({id,patch:{statut:"CLOTURE"},audit})).rejects.toMatchObject({status:409,code:"SYMMETRIC_SPLIT_WAITING"})
    return
  }
  if(stage==="FINISHED"){
    expect(split?.released_quantity).toBeNull()
    const machineActor=Number((await pool.query("SELECT created_by FROM public.ordres_fabrication WHERE id=$1",[id])).rows[0].created_by)
    const stationAudit={...audit,user_id:machineActor}
    const start=async(operation_id:string)=>{
      const work=await readOperationReadinessTx(pool,id)
      expect(work.operations.find(row=>row.id===operation_id)?.blockers).toEqual([])
      return repoStartExecution({body:{of_id:id,operation_id,activity_code:"PRODUCTION"},
        operatorUserId:machineActor,idempotencyKey:randomUUID(),audit:stationAudit,source:"ADAPTER"})
    }
    const finish=async(operation_id:string,qty_good:number)=>{
      const body=finishOperationPreviewSchema.parse({body:{of_id:id,operation_id,qty_good,complete_operation:true}}).body
      const preview=await repoPreviewFinishOperation({body,operatorUserId:machineActor})
      if(operation_id===op)expect(preview).toMatchObject({stock_receipt_allowed:false,remaining_after:0})
      return repoFinishOperation({body:{...body,preview_hash:preview.preview_hash},operatorUserId:machineActor,
        idempotencyKey:randomUUID(),actorRole:actor.role,audit:stationAudit})
    }
    const current=await readMaterialTx(pool,id)
    const cutId=current.cuttingOperationIds[0],need=current.needs[0]
    const before=(await pool.query("SELECT id,status FROM public.of_operations WHERE of_id=$1 ORDER BY phase",[id])).rows
    expect(before.map(row=>row.id)).toEqual([cutId,op])
    if(before[0].status==="TODO"){
      await transaction(pool, tx=>confirmOfScheduleTx(tx,id,machineActor),true)
      await start(cutId)
    }
    if(before[0].status!=="DONE"){
      if(!need.consumed){
        const ready=await readMaterialTx(pool,id)
        const active=ready.needs[0].reservations[0]
        const bar=Object.values(ready.needs[0].barInventories!)[0].bars[0]
        const segment=(await pool.query("SELECT id FROM public.production_pointages WHERE operation_id=$1 AND operator_user_id=$2 AND status='RUNNING'",[cutId,machineActor])).rows[0]
        await debitOfMaterial(id,materialDebitSchema.parse({
          expectedVersion:ready.version,idempotencyKey:randomUUID(),operationId:cutId,pointageId:segment.id,
          good:1,scrap:0,scrapReason:null,note:"Débit pour dix paires de recette",
          sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity:1000,yield:{good:1,scrap:0},
            bars:[{barId:bar.id,expectedVersion:bar.version,quantity:1000,yield:{good:1,scrap:0}}]}],successorOperationId:op,
        }),stationAudit)
      }
      expect((await finish(cutId,0)).operation_status).toBe("DONE")
    }
    if(before[1].status==="TODO")await start(op)
    const done=await finish(op,10)
    expect(done.operation_status).toBe("DONE")
    expect((await pool.query("SELECT quantite_bonne::int AS q FROM public.ordres_fabrication WHERE id=$1",[id])).rows[0].q).toBe(10)
    return
  }

  expect(split?.released_quantity).toBe(10)
  const order=await listCommon()
  expect.soft(order).toMatchObject({flow_stage:"DONE",quantite_bonne:10})
  if(stage==="CLOSED")expect(order.statut).toBe("CLOTURE")
  const evidence=(await pool.query(`SELECT
    (SELECT count(*)::int FROM public.production_material_debits WHERE of_id=$1) AS cuts,
    (SELECT count(*)::int FROM public.of_receipts WHERE of_id=$1) AS receipts,
    (SELECT count(*)::int FROM public.of_output_lots WHERE of_id=$1) AS output,
    (SELECT count(*)::int FROM public.of_symmetric_split_releases WHERE split_id=$2) AS decisions`,
    [id,split!.id])).rows[0]
  expect(evidence).toEqual({cuts:1,receipts:0,output:0,decisions:1})
  const check=(await pool.query(`SELECT d.id,d.code FROM public.ged_document_versions v
     JOIN public.ged_documents d ON d.id=v.document_id JOIN public.ged_document_links l ON l.document_id=d.id
     WHERE l.entity_type IN ('OF','ORDRE_FABRICATION','ORDRE-FABRICATION') AND l.entity_id=$1 AND l.link_role='RELEVE_CONTROLE_REALISE'
       AND v.id=$2 AND v.status='APPLICABLE'`,[common,split?.inspection_version_id])).rows
  expect(check).toHaveLength(1)
  const replay=await repoReleaseSymmetricOfSplit(id,split!.inspection_version_id!,audit)
  expect(replay.split?.id).toBe(split?.id)
  await expect(repoReleaseSymmetricOfSplit(id,randomUUID(),audit)).rejects.toMatchObject({code:"SYMMETRIC_SPLIT_ALREADY_RELEASED"})
  const proof=await graph(common)
  expect(proof.edges).toContainEqual(expect.objectContaining({relation:"DOCUMENTED_BY",target:"document:"+check[0].id,evidence_ref:split!.inspection_version_id}))
  const beforeSplit=(await pool.query("SELECT (created_at-interval '2 milliseconds')::text AS at FROM public.of_symmetric_split_releases WHERE split_id=$1",[split!.id])).rows[0].at
  const unreleased=await graph(common,beforeSplit)
  const isEvidence=(n:typeof proof.nodes[number])=>n.type==="document" && n.meta?.split_proof===true
  expect.soft(proof.nodes.filter(isEvidence).map(n=>n.id)).toEqual([check[0].id])
  expect(unreleased.nodes.some(isEvidence)).toBe(false)
  expect(unreleased.nodes.some(n=>n.id===check[0].id)).toBe(true)
  for(const [member,relation] of [[left,"SEPARATED_LEFT"],[right,"SEPARATED_RIGHT"]]){
    const side=await graph(member)
    const evidence={relation,source:proof.seed.node_id,target:side.seed.node_id,qty:10,unit:"pièce",proof_level:"proven"}
    expect(proof.edges).toContainEqual(expect.objectContaining(evidence))
    expect(side.edges).toContainEqual(expect.objectContaining(evidence))
    expect(side.edges.some(e=>String(e.relation).startsWith("PAIRED_"))).toBe(false)
  }
},45_000)
