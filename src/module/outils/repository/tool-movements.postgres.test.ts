import { createHash, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import pool from "../../../config/database"
import { withRealtimeOutboxTransaction as transaction } from "../../../shared/realtime/realtime-outbox-transaction"
import { repoCreateArticleTx } from "../../stock/repository/stock.repository"
import { createArticleSchema } from "../../stock/validators/stock.validators"
import { repoCreateCommandeFournisseur } from "../../commande-fournisseur/repository/commande-fournisseur.repository"
import { createCommandeSchema } from "../../commande-fournisseur/validators/commande-fournisseur.validators"
import { readToolMovementJournal, readToolTargetChoices } from "./tool-movement.repository"
import { repoReserveTool, repoTransitionAllocation } from "./outillage-lifecycle.repository"
import { linkToolSupplierOffer, listToolSupplierOffers } from "./outil-supplier-catalogue.repository"
import { outilRepository } from "./outil.repository"
import { outillageWorkshopPageQuerySchema } from "../validators/outil.validator"
import { outilService } from "../services/outil.service"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash

const code = () => "CUT-" + randomUUID().slice(0,8).toUpperCase()
async function tool(quantity = 5, reference = code()) {
  const created = await pool.query(`INSERT INTO public.gestion_outils_outil
    (designation,reference_fabricant,designation_outil_cnc,codification)
    VALUES ('Plaquette de recette',$1,'Plaquette de recette',$2) RETURNING id_outil`, [reference,code()])
  const id = created.rows[0].id_outil as number
  await pool.query("INSERT INTO public.gestion_outils_stock(id_outil,quantite,last_inventory_at) VALUES($1,$2,now())",[id,quantity])
  return {id,reference}
}
async function physical(id:number) {
  const {rows} = await pool.query(`SELECT s.quantite::float8 AS qty,
    (SELECT count(*)::int FROM public.gestion_outils_mouvement_stock m WHERE m.id_outil=s.id_outil) AS movements
    FROM public.gestion_outils_stock s WHERE s.id_outil=$1`,[id])
  return rows[0]
}

describe.runIf(isolated)("Journal de sortie outillage sur pile fictive",()=>{
  const actor = {utilisateur:"E2E_OPERATOR", user_id:0}
  beforeAll(async()=>{
    const check = (await pool.query(`SELECT current_database() db, current_user AS owner,
       to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
       (SELECT id FROM public.users WHERE username='E2E_OPERATOR') AS id`)).rows[0]
    expect(check).toMatchObject({db:"cerp_test",owner:"cerp_e2e",disposable:true,id:expect.any(Number)})
    actor.user_id = check.id
  })
  afterAll(async()=>{ await pool.end() })

  it.each(["manuel","scan"])("protège les trois outils réservés lors d'un retrait %s", async mode=>{
    const f = await tool()
    const {rowCount} = await pool.query(`INSERT INTO public.outillage_allocations
      (id_outil,piece_technique_id,piece_technique_version_id,reserved_quantity,reason)
      SELECT $1,piece_technique_id,id,3,'Essai de réservation' FROM public.piece_technique_versions
      WHERE statut='APPLICABLE' AND is_current ORDER BY id LIMIT 1`,[f.id])
    expect(rowCount).toBe(1)
    const issue = (qty:number) => mode === "manuel"
      ? outilService.sortieStock({...actor,id_outil:f.id,quantite:qty})
      : outilService.scanSortie({...actor,reference_fabricant:f.reference,quantite:qty})
    await expect(issue(3)).rejects.toMatchObject({status:409,code:"TOOL_STOCK_RESERVED"})
    expect(await physical(f.id)).toEqual({qty:5,movements:0})
    await issue(2)
    expect(await physical(f.id)).toEqual({qty:3,movements:1})
  })

  it("n'impute pas un retrait à une affaire inexistante", async()=>{
    const f = await tool()
    await expect(outilService.sortieStock({...actor,id_outil:f.id,quantite:1,affaire_id:2099999899}))
      .rejects.toMatchObject({code:"TOOL_DESTINATION_UNAVAILABLE"})
    expect(await physical(f.id)).toEqual({qty:5,movements:0})
  })

  it("refuse un code fournisseur partagé par deux fiches sans choisir la première", async()=>{
    const f = await tool()
    const other = await tool(5,f.reference)
    await expect(outilService.scanSortie({...actor,reference_fabricant:f.reference,quantite:1}))
      .rejects.toMatchObject({code:"TOOL_REFERENCE_AMBIGUOUS"})
    for (const id of [f.id,other.id]) expect(await physical(id)).toEqual({qty:5,movements:0})
  })

  it("rapproche une réponse perdue même si deux retraits identiques arrivent ensemble", async()=>{
    const f = await tool()
    const order = {...actor,id_outil:f.id,quantite:2,idempotency_key:randomUUID()}
    const run = () => outilService.sortieStock(order)
    await Promise.all([run(),run()])
    expect(await physical(f.id)).toEqual({qty:3,movements:1})
    await expect(outilService.sortieStock({...order,quantite:1})).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"})
    expect(await physical(f.id)).toEqual({qty:3,movements:1})
  })

  const rights={machine:true,affaire:true,of:true}
  async function targets() {
    const n=code()
    const {rows:[affair]}=await pool.query("INSERT INTO public.affaire(reference,statut) VALUES($1,'OUVERTE') RETURNING id::int,reference",["AFF-"+n])
    const {rows:[machine]}=await pool.query("INSERT INTO public.machines(code,name,outillage_enabled,status) VALUES($1,'Tour de recette',true,'ACTIVE') RETURNING id,code",["CN-"+n])
    return {affair,machine}
  }

  async function supplierOffer(toolId:number) {
    const reference=code()
    const {rows:[supplier]}=await pool.query("INSERT INTO public.fournisseurs(code,nom) VALUES($1,$2) RETURNING id",["F-"+reference,"Fournisseur outil "+reference])
    await pool.query("INSERT INTO public.fournisseur_domaine_lien(fournisseur_id,domaine_code) VALUES($1,'outillage')",[supplier.id])
    const {rows:[candidate]}=await pool.query(`INSERT INTO public.fournisseur_catalogue
      (fournisseur_id,type,reference_fournisseur,designation,unite,prix_unitaire,pricing_basis,devise,actif)
      VALUES ($1,'OUTILLAGE',$2,'Plaquette fictive','u',NULL,'NONE','EUR',true) RETURNING id`,[supplier.id,reference])
    await linkToolSupplierOffer(toolId,candidate.id,{kind:"MANUAL",note:"Essai de réception fictive"},{
      userId:actor.user_id,ip:null,userAgent:null,path:null,pageKey:"outils",sessionId:null,
    })
    expect(await listToolSupplierOffers(toolId)).toMatchObject([{catalogue_id:candidate.id,fournisseur_id:supplier.id}])
    return {reference,catalogueId:candidate.id as string,supplierId:supplier.id as string}
  }

  function toolAudit() {
    return {user_id:actor.user_id,ip:null,user_agent:"CERP E2E fictif",device_type:null,os:null,browser:null,path:"/test/outillage",page_key:null,client_session_id:null}
  }
  async function linkedArticle(id:number) {
    const input=createArticleSchema.parse({body:{
      designation:"Plaquette de recette "+code(),internal_reference:code(),article_category:"achat",article_categories:["consommable"],
      family_code:"CONS",unite:"u",stock_managed:false,lot_tracking:false,consumption_mode:"UNIT",
      receipt_quality_required:false,tool_id:id,
    }}).body
    const saved=await transaction(await pool.connect(),tx=>repoCreateArticleTx(tx,input,toolAudit()))
    const link=await pool.query("SELECT article_id FROM public.article_tool_links WHERE tool_id=$1",[id])
    expect(link.rows).toEqual([{article_id:saved.id}])
    return saved.id
  }

  async function toolDraft() {
    const f=await tool()
    const link=await supplierOffer(f.id)
    const article=await linkedArticle(f.id)
    const request=createCommandeSchema.parse({body:{
      tool_replenishment:{id_outil:f.id,article_linked:true},origine:"MANUEL",fournisseur_id:link.supplierId,idempotency_key:randomUUID(),
      lignes:[{type:"LIBRE_CONTROLEE",catalogue_id:link.catalogueId,reference_fournisseur:link.reference,
        designation:"Plaquette",unite:"u",quantite:3,prix_unitaire_ht:12.3456,tva_pct:5.5,
        besoins:[{besoin_type:"MANUEL",besoin_ref:"OUTIL:"+f.id,quantite_couverte:3}]}],
    }}).body
    return {f,request,link,article}
  }

  it.runIf(process.env.CERP_E2E_TOOLS_ORDER_FIXTURE==="1")("prépare un bon d’outillage pour la réception",async()=>{
    const {f,request,link,article}=await toolDraft()
    const order=await repoCreateCommandeFournisseur(request,toolAudit())
    // Fictitious order only, no supplier communication.
    await pool.query("UPDATE public.commande_fournisseur SET statut='ENVOYEE',note_interne='Fictif, aucun envoi' WHERE id=$1::uuid",[order.id])
    const {rows:[item]}=await pool.query("SELECT code FROM public.articles WHERE id=$1::uuid",[article])
    console.log("TOOL_ORDER_FIXTURE="+[f.reference,f.id,link.reference,item.code,order.code].join("|"))
  })

  it("fige le bon article de réception du brouillon sans mouvement ni double commande",async()=>{
    const {f,request,article}=await toolDraft()
    const run=()=>repoCreateCommandeFournisseur(request,toolAudit())
    const [order,replay]=await Promise.all([run(),run()])
    expect(replay.id).toBe(order.id)
    const {rows}=await pool.query(`SELECT c.statut,l.type,l.article_id,l.receipt_tool_id,l.unite_stock,l.coef_conversion::float8 AS coef,
       l.receipt_stock_managed,l.receipt_quality_required,b.besoin_ref,l.prix_unitaire_ht::text AS price
       FROM public.commande_fournisseur c JOIN public.commande_fournisseur_ligne l ON c.id=l.commande_id
       JOIN public.commande_fournisseur_ligne_besoin b ON b.ligne_id=l.id WHERE c.id=$1`,[order.id])
    expect.soft(rows).toEqual([{statut:"BROUILLON",type:"ARTICLE",article_id:article,receipt_tool_id:f.id,
      unite_stock:"u",coef:1,receipt_stock_managed:false,receipt_quality_required:false,besoin_ref:"OUTIL:"+f.id,price:"12.3456"}])
    await expect.soft(repoCreateCommandeFournisseur({...request,lignes:[{...request.lignes[0],prix_unitaire_ht:13}]},toolAudit())).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"})
    const wrong={...request,idempotency_key:randomUUID(),lignes:[{...request.lignes[0],unite:"boîte"}]}
    await expect.soft(repoCreateCommandeFournisseur(wrong,toolAudit())).rejects.toMatchObject({code:"TOOL_PURCHASE_UNIT_MISMATCH"})
    expect(await physical(f.id)).toEqual({qty:5,movements:0})
  },20000)

  it.runIf(process.env.CERP_E2E_TOOLS_PURCHASE_FIXTURE==="1")("prépare un fournisseur outillage pour Chromium",async()=>{
    const f=await tool(5)
    const link=await supplierOffer(f.id)
    await linkedArticle(f.id)
    console.log("TOOL_PURCHASE_FIXTURE="+[f.reference,f.id,link.reference,link.catalogueId,link.supplierId].join("|"))
  })

  it("comptabilise l’entrée d’outillage et son prix une fois par bon de réception",async()=>{
    const f=await tool(5)
    const link=await supplierOffer(f.id)
    expect((await outilRepository.findById(f.id))?.purchasing).toEqual({offers:true,receipts:true,articleLinked:false})
    const body={...actor,id_outil:f.id,quantite:3,fournisseur_id:link.supplierId,
      prix_unitaire_ht:12.3456,devise:"EUR",unite:"u",purchased_at:new Date().toISOString().slice(0,10),
      idempotency_key:randomUUID(),reception_ref:"BL-"+link.reference,reason:"reception_outillage"}
    const result=await Promise.all([outilService.reapprovisionner(body),outilService.reapprovisionner(body)])
    expect(result.map(r=>r.idempotent_replay).sort()).toEqual([false,true])
    await expect(outilService.reapprovisionner({...body,quantite:4})).rejects.toMatchObject({status:409,code:"IDEMPOTENCY_KEY_REUSED"})
    await expect.soft(outilService.reapprovisionner({...body,idempotency_key:randomUUID()})).rejects.toMatchObject({status:409,code:"TOOL_RECEIPT_ALREADY_RECORDED"})
    const {rows}=await pool.query("SELECT quantite,prix_unitaire_ht::text AS price, purchase_source_ref AS ref FROM public.outillage_tool_actual_purchase_prices WHERE id_outil=$1",[f.id])
    const links=(await pool.query(`SELECT m.id_mouvement AS movement,p.id AS purchase FROM public.outillage_tool_receipt_idempotence i
      JOIN public.gestion_outils_mouvement_stock m ON m.id_mouvement::text=i.result->>'movement_id'
      JOIN public.outillage_tool_actual_purchase_prices p ON p.id::text=i.result->>'purchase_id' AND p.id_outil=m.id_outil
      WHERE i.actor_id=$1 AND i.idempotency_key=$2 AND p.id_outil=$3`,[actor.user_id,body.idempotency_key,f.id])).rows
    const receiptLog=await readToolMovementJournal({id_outil:f.id,limit:10},{machine:false,affaire:false,of:false})
    expect.soft(receiptLog.items).toMatchObject([{reason:"Réception fournisseur · "+body.reception_ref}])
    expect(links).toHaveLength(1)
    expect(result[0]).toMatchObject({purchase_id:links[0].purchase,movement_id:String(links[0].movement)})
    expect(rows).toEqual([{quantite:3,price:"12.3456",ref:body.reception_ref}])
    expect(await physical(f.id)).toEqual({qty:8,movements:1})
    await pool.query("UPDATE public.fournisseurs SET actif=false WHERE id=$1",[link.supplierId])
    expect.soft(await listToolSupplierOffers(f.id)).toEqual([])
    await expect(outilService.reapprovisionner({...body,idempotency_key:randomUUID(),reception_ref:"AUTRE"})).rejects.toMatchObject({status:422})
    expect(await physical(f.id)).toEqual({qty:8,movements:1})
  })

  it.runIf(process.env.CERP_E2E_TOOLS_FIXTURE==="1")("prépare un lot distinct de cinq outils pour Chromium",async()=>{
    const f=await tool(5)
    const {affair,machine}=await targets()
    await pool.query(`INSERT INTO public.outillage_allocations(id_outil,piece_technique_id,piece_technique_version_id,reserved_quantity,reason)
      SELECT $1,piece_technique_id,id,2,'Essai de réservation' FROM public.piece_technique_versions WHERE statut='APPLICABLE' AND is_current LIMIT 1`,[f.id])
    const check=await outilRepository.findAllFiltered({q:f.reference})
    expect(check[0]).toMatchObject({quantite_reservee:2,quantite_disponible:3})
    console.log("OUTILLAGE_FIXTURE="+[f.reference,machine.code,affair.reference].join("|"))
  })

  it("affiche les quantités disponibles dans la liste et retire les fiches intégralement réservées",async()=>{
    const f=await tool()
    const params={q:f.reference,only_in_stock:true}
    await pool.query(`INSERT INTO public.outillage_allocations(id_outil,piece_technique_id,piece_technique_version_id,reserved_quantity,reason)
      SELECT $1,piece_technique_id,id,3,'Essai de réservation' FROM public.piece_technique_versions WHERE statut='APPLICABLE' AND is_current LIMIT 1`,[f.id])
    const first=await outilRepository.findAllFiltered(params)
    expect(first).toContainEqual(expect.objectContaining({id_outil:f.id,quantite_stock:5,quantite_reservee:3,quantite_disponible:2}))
    await outilService.sortieStock({...actor,id_outil:f.id,quantite:2})
    expect(await outilRepository.findAllFiltered(params)).toHaveLength(0)
    const page=await outilRepository.getWorkshopPage(outillageWorkshopPageQuerySchema.parse({q:f.reference}))
    expect(page.items[0]).toMatchObject({id_outil:f.id,quantite_disponible:0,quantite_stock:3})
  })

  it("accepte la référence CERP d’une affaire ouverte sans numéro historique",async()=>{
    const f=await tool()
    const {affair}=await targets()
    await outilService.sortieStock({...actor,id_outil:f.id,quantite:1,affaire_id:affair.id,idempotency_key:randomUUID()})
    const journal=await readToolMovementJournal({affaire_id:affair.id,limit:10},rights)
    expect(journal.items).toMatchObject([{affaire_numero:affair.reference,quantite:1}])
  })

  it("retrouve le mouvement par machine et affaire, masque les cibles interdites et garde les numéros d’origine",async()=>{
    const f=await tool()
    const {affair,machine}=await targets()
    expect(await readToolTargetChoices("affaire",affair.reference)).toMatchObject([{value:String(affair.id),code:affair.reference}])
    expect(await readToolTargetChoices("machine",machine.code)).toMatchObject([{value:machine.id,code:machine.code}])
    const order={...actor,id_outil:f.id,quantite:3,machine_id:machine.id,affaire_id:affair.id,idempotency_key:randomUUID()}
    await outilService.sortieStock(order)
    const back={...order,quantite:1,idempotency_key:randomUUID()}
    await Promise.all([outilService.retourStock(back),outilService.retourStock(back)])
    await pool.query("UPDATE public.machines SET name=$1,outillage_enabled=false WHERE id=$2",[code(),machine.id])
    await pool.query("UPDATE public.affaire SET statut='CLOTUREE' WHERE id=$1",[affair.id])
    await outilService.sortieStock(order)
    expect(await physical(f.id)).toEqual({qty:3,movements:2})
    await expect(outilService.sortieStock({...order,idempotency_key:randomUUID()})).rejects.toMatchObject({code:"TOOL_DESTINATION_UNAVAILABLE"})
    expect(await readToolTargetChoices("affaire",affair.reference,true)).toMatchObject([{code:affair.reference}])
    expect(await readToolTargetChoices("machine",machine.code,true)).toMatchObject([{code:machine.code}])
    expect(await readToolTargetChoices("affaire",affair.reference)).toHaveLength(0)
    expect(await readToolTargetChoices("machine",machine.code)).toHaveLength(0)
    const filters={machine_id:machine.id,affaire_id:affair.id,limit:1}
    const first=await readToolMovementJournal(filters,rights)
    const expected={affaire_numero:affair.reference,machine_code:machine.code,reference:f.reference}
    expect(first.items).toMatchObject([{...expected,type_mouvement:"entrée",quantite:1}])
    expect(first.before).toBeGreaterThan(0)
    expect((await readToolMovementJournal({...filters,before:first.before!},rights))).toMatchObject({
      items:[{...expected,type_mouvement:"sortie",quantite:3}],before:null})
    const denied={machine:false,affaire:false,of:false}
    await expect(readToolMovementJournal(filters,denied)).rejects.toMatchObject({status:403})
    const result=await readToolMovementJournal({id_outil:f.id,limit:20},denied)
    expect(result.items.every(m=>!m.machine_id&&!m.machine_code&&!m.affaire_id&&!m.affaire_numero)).toBe(true)
    expect(await physical(f.id)).toEqual({qty:3,movements:2})
  })

  it("retrouve le numéro d’origine sans proposer deux fois la même affaire renommée",async()=>{
    const f=await tool()
    const {affair}=await targets()
    const command={...actor,id_outil:f.id,quantite:1,affaire_id:affair.id}
    await outilService.sortieStock({...command,idempotency_key:randomUUID()})
    const renamed=affair.reference+"-B",value=String(affair.id)
    await pool.query("UPDATE public.affaire SET reference=$1 WHERE id=$2",[renamed,affair.id])
    await outilService.retourStock({...command,idempotency_key:randomUUID()})
    expect.soft(await readToolTargetChoices("affaire",affair.reference,true)).toMatchObject([{value,code:affair.reference}])
    expect.soft(await readToolTargetChoices("affaire",affair.reference.slice(0,-1),true)).toMatchObject([{value,code:renamed}])
    const journal=await readToolMovementJournal({affaire_id:affair.id,limit:10},rights)
    expect(journal.items).toMatchObject([{affaire_numero:renamed},{affaire_numero:affair.reference}])
  })

  it("sérialise la réservation, la sortie et le retour, puis impute une seule fois à l’OF parent",async()=>{
    const f=await tool()
    const {affair}=await targets()
    const snapshot=JSON.stringify({operations:[],test:"Sortie outil"})
    const {rows:[of]}=await pool.query(`WITH recorded AS (INSERT INTO public.ordres_fabrication(numero,piece_technique_id,piece_technique_version_id,affaire_id,
      technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,technical_readiness,created_by,quantite_lancee,statut)
      SELECT $1,v.piece_technique_id,v.id,$2,$3,$4,now(),'VALIDATED',$5,3,'BROUILLON' FROM public.piece_technique_versions v
      WHERE v.is_current AND v.statut='APPLICABLE' AND (v.date_effet IS NULL OR v.date_effet <= current_date)
      ORDER BY v.id LIMIT 1 RETURNING id::int,numero,piece_technique_id,piece_technique_version_id),
      companion AS (INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
      SELECT id,piece_technique_version_id,$3,$4,$5 FROM recorded)
      SELECT * FROM recorded`,["OF-"+code(),affair.id,snapshot,createHash("sha256").update(snapshot).digest("hex"),actor.user_id])
    await pool.query("INSERT INTO public.piece_version_tool_requirements(piece_technique_version_id,id_outil,required_quantity) VALUES($1,$2,3)",[of.piece_technique_version_id,f.id])
    const ctx={user_id:actor.user_id,username:actor.utilisateur,ip:null,user_agent:null,path:null,page_key:null,client_session_id:null,correlation_id:null}
    const event={quantity:3,notes:null,reason:"Recette du retour en magasin"}
    const key=randomUUID()
    const reserve=()=>repoReserveTool({...event,id_outil:f.id,piece_technique_id:of.piece_technique_id,
      piece_technique_version_id:of.piece_technique_version_id,of_id:of.id},key,ctx)
    const allocated=await Promise.all([reserve(),reserve()])
    expect(allocated.map(r=>r.replayed).sort()).toEqual([false,true])
    const id=allocated[0].allocation.id
    for(const action of ["ISSUE","RETURN"] as const){
      const token=randomUUID()
      const transition=()=>repoTransitionAllocation(id,action,event,token,ctx)
      const pair=await Promise.all([transition(),transition()])
      expect(pair.map(r=>r.replayed).sort()).toEqual([false,true])
    }
    const journal=await readToolMovementJournal({affaire_id:affair.id,limit:10},rights)
    expect(journal.items).toMatchObject([
      {type_mouvement:"entrée",from_allocation:true,of_numero:of.numero,quantite:3},
      {type_mouvement:"sortie",from_allocation:true,of_numero:of.numero,quantite:3},
    ])
    expect(await physical(f.id)).toEqual({qty:5,movements:2})
  })
})
