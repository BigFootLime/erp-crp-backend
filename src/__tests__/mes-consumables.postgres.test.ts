import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { repoFetchNeighborsBatched } from "../module/traceability/repository/traceability-neighbors.repository"
import { svcGetTraceabilityChain } from "../module/traceability/services/traceability-360.service"
import pool from "../config/database"
import { withRealtimeOutboxTransaction as transaction } from "../shared/realtime/realtime-outbox-transaction"
import { repoCreateArticleTx } from "../module/stock/repository/stock.repository"
import { createArticleSchema } from "../module/stock/validators/stock.validators"
import { createMaterialDraftsTx } from "../module/commande-fournisseur/repository/commande-fournisseur.repository"
import { readExpectedReceiptLinesTx } from "../module/receptions/repository/expected-receipts.repository"
import { repoAttachDocuments } from "../module/receptions/repository/receptions.repository"
import { prepareGroupedReceipt, confirmGroupedReceipt } from "../module/receptions/repository/grouped-receipts.repository"
import { getConsumableSupply, depleteConsumablePack, replenishConsumable } from "../module/stock/repository/consumable-supply.repository"
import { readOfDossierTx } from "../module/production/repository/of-dossier.repository"
import { getOfConsumables } from "../module/production/repository/consumable-procurement-read.repository"
import { configureOfConsumable, prepareOfConsumables, withdrawOfConsumable } from "../module/production/repository/consumable-procurement.repository"
import { OF_MARGIN_CONSUMABLE_SOURCES_SQL } from "../module/margin-engine/repository/consumable-cost-sources.sql"
import { consumableWithdrawalOwnsMovement } from "../module/stock/repository/consumable-movement-guard"

// Extends the disposable E2E chain. No real supplier is contacted and no
// pre-existing OF or stock is modified. Only new fictitious rows are written.
const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_CONSUMABLES_PG === "1"

describe.runIf(isolated)("Réception et consommation sur OF avec stock fictif",()=>{
  const audit = {user_id:0,ip:null,user_agent:"CERP E2E fictif",device_type:null,os:null,browser:null,path:"/test/consommables",page_key:null,client_session_id:null}
  const destination = {magasinId:"", emplacementId:0}
  const supplier = randomUUID()
  const ref = () => "CON-" + randomUUID().slice(0,8).toUpperCase()
  beforeAll(async()=>{
    const check = (await pool.query(`SELECT current_database() db, current_user AS owner,
       to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
       (SELECT id FROM public.users WHERE username='KEENAN') AS id,
       magasin_id::text AS "magasinId",id::int AS "emplacementId"
       FROM public.emplacements WHERE code='MP-REC-IHM'`)).rows
    expect(check).toEqual([{db:"cerp_test",owner:"cerp_e2e",disposable:true,id:expect.any(Number),magasinId:expect.any(String),emplacementId:expect.any(Number)}])
    audit.user_id=check[0].id
    destination.magasinId=check[0].magasinId
    destination.emplacementId=check[0].emplacementId
    await pool.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,$3)", [supplier,ref(),"Consommables fictifs "+ref()])
  })
  afterAll(async()=>{ await pool.end() })

  async function purchase(mode:"UNIT"|"GLOBAL_PACK",qty:number,lotTracking=mode==="GLOBAL_PACK") {
    const reference=ref()
    const input=createArticleSchema.parse({body:{
      designation:(mode==="UNIT"?"Vis M6 de recette ":"Rondelles de recette ")+reference,
      article_category:"achat",article_categories:["consommable"],family_code:"CONS",unite:"u",stock_managed:true,
      lot_tracking:lotTracking,consumption_mode:mode,purchase_pack_qty:100,receipt_quality_required:false,internal_reference:reference,
      supplier_conditions:[{supplier_id:supplier,preferred:true,reference_fournisseur:reference,prix_unitaire:2,unite:"u",unite_stock:"u",
        coef_conversion:1,devise:"EUR",delai_jours:5,lot_achat:100,actif:true}],
    }}).body
    const saved=await transaction(await pool.connect(),tx=>repoCreateArticleTx(tx,input,audit))
    const {article,catalogues:[c]}=await getConsumableSupply(saved.id)
    expect(c).toMatchObject({supplierId:supplier,reference,price:2})
    const [order]=await transaction(await pool.connect(),tx=>createMaterialDraftsTx(tx,[{
      type:"ARTICLE",needId:null,ofId:null,sourceRef:article.id,articleId:article.id,designation:article.designation,
      supplierId:supplier,currency:"EUR",destinationId:destination.magasinId,unit:"u",stockUnit:"u",coefficient:1,
      catalogueId:c.id,supplierReference:c.reference,quantity:qty,assigned:0,price:2,due:null,delay:5,requirements:[],operation:"Recette fictive",
    }],audit))
    // Only the fresh order is marked sent, without an e-mail.
    await pool.query("UPDATE public.commande_fournisseur SET statut='ENVOYEE',note_interne='Fictif, aucun envoi' WHERE id=$1::uuid",[order.id])
    const lineId=(await pool.query("SELECT id::text FROM public.commande_fournisseur_ligne WHERE commande_id=$1::uuid",[order.id])).rows[0].id as string
    return {article,order,lineId,reference}
  }
  type Purchase = Awaited<ReturnType<typeof purchase>>

  async function orderFor(f:Purchase, quantities=[30]){
    const {article:a}=f
    const purchases=quantities.map(quantite=>({
      id:randomUUID(),type_achat:"CONSOMMABLE",article_id:a.id,quantite,unite_prix:a.unit,designation:a.designation,fournisseur_id:supplier,
      article_policy:{consumable:true,unit:a.unit,stock_managed:true,consumption_mode:a.consumption_mode,receipt_quality_required:false},
    }))
    const snapshot=JSON.stringify({preparation_evidence:{purchases}})
    const hash=createHash("sha256").update(snapshot).digest("hex")
    const number="OF-"+ref(), affair="AFF-"+ref()
    const id=await transaction(await pool.connect(),async tx=>{
      const customerOrder=(await tx.query("INSERT INTO public.affaire(reference,statut) VALUES($1,'OUVERTE') RETURNING id",[affair])).rows[0].id
      const of=(await tx.query(`INSERT INTO public.ordres_fabrication(numero,piece_technique_id,piece_technique_version_id,affaire_id,quantite_lancee,technical_snapshot,
          technical_snapshot_sha256,technical_snapshot_at,technical_readiness,notes,created_by,updated_by)
        SELECT $1,piece_technique_id,piece_technique_version_id,$2,1,$3::jsonb,$4,now(),'VALIDATED','Consommables fictifs',$5,$5
        FROM public.ordres_fabrication WHERE id=1 AND numero ~ '^OF-[0-9]{4}-000001$' AND statut='TERMINE'
          AND piece_technique_version_id IS NOT NULL RETURNING id::int,piece_technique_version_id`,
        [number,customerOrder,snapshot,hash,audit.user_id])).rows[0]
      if(!of) throw new Error("Exécuter mes-chain.spec.ts jusqu’à la facturation du premier OF avant le scénario consommables.")
      await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2,$3::jsonb,$4,$5)`,
        [of.id,of.piece_technique_version_id,snapshot,hash,audit.user_id])
      const revision=(await tx.query(`INSERT INTO public.of_revisions(of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,motif,author_user_id)
        VALUES($1,1,'R01','ACTIVE',$2::jsonb,$3,'Fictif',$4) RETURNING id`,[of.id,snapshot,hash,audit.user_id])).rows[0].id
      await tx.query("INSERT INTO public.of_operations(of_id,revision_id,phase,designation,status) VALUES($1,$2,10,'Montage fictif','DONE')",[of.id,revision])
      const dossier=await readOfDossierTx(tx,of.id)
      await tx.query(`INSERT INTO public.of_dossier_validations(of_id,source_hash,planning_revision,evidence,decided_by)
        SELECT $1,$2,revision,'{"fixture":"CON"}'::jsonb,$3 FROM public.planning_central_settings WHERE singleton`,[of.id,dossier.sourceHash,audit.user_id])
      return of.id as number
    })
    let view=await getOfConsumables(id)
    expect(view.dossierStatus).toBe("COMPLETE")
    for(const need of view.needs) view=await configureOfConsumable(id,{idempotencyKey:randomUUID(),expectedVersion:view.version,
      sourceRef:need.key,supplierId:supplier,destinationId:destination.magasinId},audit)
    return {id,number,affair,view}
  }

  it.runIf(process.env.CERP_E2E_CONSUMABLES_FIXTURE==="1")("prépare un achat fictif pour Chromium",async()=>{
    const f=await purchase("UNIT",100)
    const of=await orderFor(f)
    console.log("CONSUMABLE_FIXTURE="+[f.order.code,f.article.code,f.article.id,f.reference,of.id,of.number,of.affair].join("|"))
  })

  async function expected(f:Purchase){
    const {items}=await readExpectedReceiptLinesTx(pool,{page:1,pageSize:100},[f.lineId])
    expect(items).toHaveLength(1)
    return items[0]
  }
  async function receive(f:Purchase,quantity:number,counts:number[]=[]){
    const bl="BL-"+ref()
    const receipt=await prepareGroupedReceipt({idempotencyKey:randomUUID(),supplierId:supplier,reference:bl,date:new Date().toISOString().slice(0,10)},audit)
    const line=await expected(f)
    const supplierLotCode="LOT-"+f.reference
    const input={idempotencyKey:randomUUID(),lines:[{lineId:f.lineId,expectedVersion:line.version,quantity,destination,
      supplierLotCode,packs:counts.map(q=>({quantity:q,supplierLotCode})),overReceiptReason:null}]}
    await expect(confirmGroupedReceipt(receipt.id,input,audit)).rejects.toMatchObject({code:"RECEIPT_DELIVERY_NOTE_REQUIRED"})
    const dir=await mkdtemp(join(tmpdir(),"cerp-consumables-"))
    const path=join(dir,bl+".txt")
    onTestFinished(async()=>{ await rm(path,{force:true}); await rmdir(join(dir,".secure-delete")).catch(e=>{if(e.code!=="ENOENT") throw e}); await rmdir(dir) })
    const content=Buffer.from("BL FICTIF "+bl+" - "+quantity+" u")
    await writeFile(path,content,{flag:"wx"})
    const docs=await repoAttachDocuments(receipt.id,{document_type:"BON_LIVRAISON",label:"BL fictif"},
      [{path,originalname:bl+".txt",mimetype:"text/plain",size:content.length}],audit)
    expect(docs).toHaveLength(1)
    const result=await confirmGroupedReceipt(receipt.id,input,audit)
    expect(await confirmGroupedReceipt(receipt.id,input,audit)).toEqual(result)
    return result
  }
  const total=async(f:Purchase)=>Number((await pool.query("SELECT sum(qty_total) AS total FROM public.stock_levels WHERE article_id=$1",[f.article.id])).rows[0].total)
  const prepare=(ofId:number,view:Awaited<ReturnType<typeof getOfConsumables>>,purchase=false)=>prepareOfConsumables(ofId,{
    idempotencyKey:randomUUID(),expectedVersion:view.version,needs:view.needs.map(n=>({key:n.key,reserve:true,purchase,existingPurchasesReviewed:true,future:[]})),
  },audit,{reserve:true,purchase:true})

  it("réceptionne 60 puis 40 et impute seulement deux retraits à l’OF",async()=>{
    const f=await purchase("UNIT",100)
    const of=await orderFor(f)
    await receive(f,60)
    expect(await expected(f)).toMatchObject({received:60,remaining:40})
    expect(await total(f)).toBe(60)
    await receive(f,40)
    expect(await total(f)).toBe(100)
    const {coverage}=await prepare(of.id,await getOfConsumables(of.id))
    const [need]=coverage.needs, [reservation]=need.reservations
    expect(need).toMatchObject({reserved:30,consumed:0})
    const part={idempotencyKey:randomUUID(),expectedVersion:coverage.version,reservationId:reservation.id,
      reservationVersion:reservation.rowVersion,scan:f.reference,quantity:10,reason:"Remise de vis"}
    await expect(withdrawOfConsumable(of.id,{...part,scan:"AUTRE"},audit)).rejects.toMatchObject({code:"CONSUMABLE_SCAN_MISMATCH"})
    const [first,replay]=await Promise.all([withdrawOfConsumable(of.id,part,audit),withdrawOfConsumable(of.id,part,audit)])
    expect(replay).toEqual(first)
    expect(await total(f)).toBe(90)
    await expect(withdrawOfConsumable(of.id,{...part,quantity:15},audit)).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"})
    const view=await getOfConsumables(of.id), [r]=view.needs[0].reservations
    expect(r).toMatchObject({reserved:30,consumed:10})
    const rest={...part,expectedVersion:view.version,idempotencyKey:randomUUID(),reservationVersion:r.rowVersion,quantity:20}
    const last=await withdrawOfConsumable(of.id,rest,audit)
    expect(await total(f)).toBe(70)
    for (const withdrawal of [first,last]) expect(await consumableWithdrawalOwnsMovement(pool,withdrawal.stockMovementId)).toBe(true)
    const {rows}=await pool.query(OF_MARGIN_CONSUMABLE_SOURCES_SQL,[of.id])
    expect(rows).toHaveLength(2)
    expect(rows.map(item=>item.source_ref).sort()).toEqual([first.stockMovementId,last.stockMovementId].sort())
    expect(rows.map(item=>Number(item.quantity)).sort()).toEqual([10,20])
    expect(rows.every(item=>item.source_type==="CONSUMABLE_WITHDRAWAL_STOCK_COST")).toBe(true)

    const neighbors=(type:"of"|"stock_movement"|"reservation"|"lot",id:string,direction:"upstream"|"downstream",asOf:string|null=null)=>
      repoFetchNeighborsBatched([{type,id}],direction,{asOf,lateralOn:"downstream"})
    const movements=[first,last].map(item=>item.stockMovementId)
    const upstream=await neighbors("of",String(of.id),"upstream")
    const consumed=upstream.filter(e=>e.relation==="CONSUMED_BY" && e.from.type==="stock_movement")
    expect.soft(consumed.map(e=>e.from.id).sort()).toEqual([...movements].sort())
    const downstream=await neighbors("reservation",reservation.id,"downstream")
    const recorded=downstream.filter(e=>e.relation==="MOVED_BY")
    expect.soft(recorded.map(e=>e.qty).sort()).toEqual([10,20])
    for(const [index,id] of movements.entries()){
      const expected={qty:index===0?10:20,unit:"u",proof_level:"proven"}
      expect.soft(consumed.find(e=>e.from.id===id)).toMatchObject(expected)
      expect.soft(recorded.find(e=>e.to.id===id)).toMatchObject(expected)
      const parent=(await neighbors("stock_movement",id,"upstream")).find(e=>e.from.id===reservation.id)
      const owner=(await neighbors("stock_movement",id,"downstream")).find(e=>e.to.id===String(of.id))
      expect.soft(parent).toMatchObject({...expected,relation:"MOVED_BY"})
      expect.soft(owner).toMatchObject({...expected,relation:"CONSUMED_BY"})
    }
    const before=(await pool.query("SELECT (posted_at-INTERVAL '1 microsecond')::text AS stamp FROM public.stock_movements WHERE id=$1",[last.stockMovementId])).rows[0].stamp
    const then=await neighbors("of",String(of.id),"upstream",before)
    expect.soft(then.filter(e=>e.from.type==="stock_movement").map(e=>e.from.id)).toEqual([first.stockMovementId])
    const lotId=reservation.lotId!
    const evidence=(edges:typeof upstream)=>edges.filter(e=>e.from.type==="lot" && e.from.id===lotId &&
      e.to.type==="of" && e.to.id===String(of.id) && e.relation==="CONSUMED_BY").map(e=>e.qty).sort()
    expect.soft(evidence(upstream)).toEqual([10,20])
    expect.soft(evidence(then)).toEqual([10])
    const out=await neighbors("lot",lotId,"downstream")
    expect.soft(evidence(out)).toEqual([10,20])
    const ins=await neighbors("lot",lotId,"upstream")
    const receipts=ins.filter(e=>e.from.type==="stock_movement" && e.relation==="MOVED_BY")
    expect.soft(receipts).toHaveLength(1)
    expect.soft(out.filter(e=>e.to.type==="stock_movement").map(e=>e.to.id).sort()).toEqual([...movements].sort())
    for(const entry of receipts) {
      expect.soft((await neighbors("stock_movement",entry.from.id,"downstream"))
        .filter(e=>e.to.id===lotId).map(e=>e.qty)).toEqual([entry.qty])
    }
    for (const id of movements){
      const parents=await neighbors("stock_movement",id,"upstream")
      const children=await neighbors("stock_movement",id,"downstream")
      expect.soft(parents.filter(e=>e.from.id===lotId)).toHaveLength(1)
      expect.soft(children.some(e=>e.to.type==="lot")).toBe(false)
    }
    expect.soft((await neighbors("stock_movement",last.stockMovementId,"upstream",before))
      .filter(e=>e.from.type==="lot")).toHaveLength(0)
    const actor=(await pool.query("SELECT id,role FROM public.users WHERE id=$1",[audit.user_id])).rows[0]
    const graph=await svcGetTraceabilityChain({actorId:actor.id,role:actor.role,maxDepth:1,direction:"upstream",moduleGranted:true,seed:{type:"of",id:String(of.id)}})
    expect.soft(graph.nodes.filter(node=>node.type==="stock_movement").map(node=>node.id).sort()).toEqual([...movements].sort())
    expect.soft(graph.nodes.find(node=>node.type==="affaire")).toMatchObject({code:of.affair})
    expect.soft(JSON.stringify(graph)).not.toContain(part.idempotencyKey)
    const scope={actorId:actor.id,role:actor.role,moduleGranted:true}
    const other=await purchase("UNIT",100)
    const full=await svcGetTraceabilityChain({...scope,maxDepth:12,seed:{type:"of",id:String(of.id)}})
    const version=full.nodes.find(n=>n.type==="piece_version")
    expect(version).toBeDefined()
    // The part definition is shared with the invoiced order. Reusing the
    // drawing does not make that other order a consumer of these supplies.
    expect.soft(full.nodes.filter(n=>n.type==="of").map(n=>n.id)).toEqual([String(of.id)])
    expect.soft(full.nodes.some(n=>n.type==="facture" || n.type==="bon_livraison")).toBe(false)
    expect.soft(full.truncated.node_budget_reached).toBe(false)
    expect.soft(full.nodes.filter(n=>n.type==="fournisseur").map(n=>n.id)).toEqual([supplier])
    expect.soft(full.nodes.filter(n=>n.type==="commande_fournisseur").map(n=>n.id)).toEqual([f.order.id])
    const purchaseRoot={type:"commande_fournisseur" as const,id:f.order.id}
    const received=await svcGetTraceabilityChain({...scope,seed:purchaseRoot,direction:"downstream",maxDepth:2})
    const lines=received.edges.filter(e=>e.source===received.seed.node_id && e.relation==="RECEIVED_IN")
    expect.soft(lines.map(e=>e.qty).sort()).toEqual([40,60])
    expect.soft(lines.every(e=>e.unit==="u")).toBe(true)
    expect.soft(received.nodes.filter(n=>n.type==="lot")).toHaveLength(2)
    expect.soft(full.nodes.filter(n=>n.type==="lot").map(n=>n.id)).toEqual([lotId])
    const betweenReceipts=(await pool.query(`SELECT (max(rl.created_at)-INTERVAL '1 microsecond')::text AS stamp
      FROM public.reception_fournisseur_lignes rl WHERE rl.commande_fournisseur_ligne_id=$1`,[f.lineId])).rows[0].stamp
    const initial=await svcGetTraceabilityChain({...scope,seed:purchaseRoot,asOf:betweenReceipts,direction:"downstream",maxDepth:2})
    expect.soft(initial.edges.filter(e=>e.source===initial.seed.node_id && e.relation==="RECEIVED_IN").map(e=>e.qty)).toEqual([60])
    const latest=received.nodes.find(n=>n.type==="reception_ligne" && n.qty===40)
    expect(latest).toBeDefined()
    const fromFuture=await svcGetTraceabilityChain({...scope,asOf:betweenReceipts,maxDepth:2,seed:{type:"reception_ligne",id:latest!.id}})
    expect.soft(fromFuture.edges).toHaveLength(0)
    const allOrders=await svcGetTraceabilityChain({...scope,maxDepth:1,direction:"downstream",seed:{type:"fournisseur",id:supplier}})
    expect.soft(allOrders.nodes.filter(n=>n.type==="commande_fournisseur").map(n=>n.id)).toEqual(expect.arrayContaining([f.order.id,other.order.id]))
    const sibling=await svcGetTraceabilityChain({...scope,maxDepth:1,direction:"downstream",seed:{type:"piece_version",id:version!.id}})
    expect.soft(sibling.nodes.filter(n=>n.type==="of").map(n=>n.id)).toEqual(expect.arrayContaining(["1",String(of.id)]))
    // An order price is not the applied cost of the issued stock.
    expect(rows.every(item=>item.amount_ht===null)).toBe(true)
    expect((await getOfConsumables(of.id)).needs[0]).toMatchObject({reserved:0,consumed:30,missing:0})
  })

  it("réserve les deux lignes même article sans compter deux fois le stock physique",async()=>{
    const f=await purchase("UNIT",100)
    await receive(f,100)
    const of=await orderFor(f,[60,60])
    const result=await prepare(of.id,of.view,true)
    expect(result.coverage.needs.map(n=>n.reserved)).toEqual([60,40])
    expect(result.coverage.needs.map(n=>n.expected)).toEqual([0,20])
    expect(result.commands).toHaveLength(1)
    const line=await pool.query("SELECT quantite::int AS q FROM public.commande_fournisseur_ligne WHERE commande_id=$1",[result.commands[0].id])
    expect(line.rows).toEqual([{q:100}])
  })
  it("le stock global est partagé et doit être soldé pour la quantité totale relue",async()=>{
    const f=await purchase("GLOBAL_PACK",200)
    await receive(f,200,[100,100])
    const current=await getConsumableSupply(f.article.id)
    expect(current.stock.map(item=>item.total)).toEqual([100,100])
    const [first,other]=current.stock
    expect(first.lotId).not.toEqual(other.lotId)
    expect(first.lotCode).toBeTruthy()
    const command={idempotencyKey:randomUUID(),expectedVersion:current.version,lotId:first.lotId,scan:first.lotCode!,
      expectedQuantity:200,reason:"Épuisement de tous les contenants fictifs"}
    await expect(depleteConsumablePack(f.article.id,{...command,scan:other.lotCode!},audit)).rejects.toMatchObject({code:"CONSUMABLE_SCAN_MISMATCH"})
    await expect(depleteConsumablePack(f.article.id,{...command,expectedQuantity:100},audit)).rejects.toMatchObject({status:409})
    expect(await total(f)).toBe(200)
    const global={...command,lotId:null}
    await expect(depleteConsumablePack(f.article.id,{...global,scan:"AUTRE-LOT"},audit)).rejects.toMatchObject({code:"CONSUMABLE_SCAN_MISMATCH"})
    const result=await depleteConsumablePack(f.article.id,global,audit)
    expect(await depleteConsumablePack(f.article.id,global,audit)).toEqual(result)
    expect(result.movementIds).toHaveLength(2)
    expect(result.quantity).toBe(200)
    expect(await total(f)).toBe(0)
    const supply=await getConsumableSupply(f.article.id)
    const buy=await replenishConsumable(f.article.id,{expectedVersion:supply.version,idempotencyKey:randomUUID(),supplierId:supplier,
      destinationId:destination.magasinId,stockQuantity:120,existingPurchasesReviewed:true,reason:"Essai achat anticipé"},audit)
    const {rows}=await pool.query("SELECT quantite::int AS qty FROM public.commande_fournisseur_ligne WHERE commande_id=$1",[buy.commands[0].id])
    expect(rows).toEqual([{qty:200}])
    expect(await total(f)).toBe(0)
  })

  it.runIf(process.env.CERP_E2E_CONSUMABLES_PACK_FIXTURE==="1")("prépare un stock commun pour Chromium",async()=>{
    const f=await purchase("GLOBAL_PACK",200)
    await receive(f,200,[100,100])
    const current=await getConsumableSupply(f.article.id)
    expect(current.stock.map(item=>item.total)).toEqual([100,100])
    console.log("PACK_FIXTURE="+[f.article.code,f.article.id,f.reference,...current.stock.map(item=>item.lotCode)].join("|"))
  })
})
