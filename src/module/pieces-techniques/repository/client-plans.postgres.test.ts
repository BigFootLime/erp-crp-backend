import {linkDeliveryReuse} from "../../production/repository/reuse-delivery-plan"
import {finalizeVersionTx} from "./finalize-version.repository"
import {describe,it,expect} from 'vitest'
import {checkOrderPlans,readAllowances,type Position} from '../../commande-client/domain/plan-allocation'
import {assertPlanShipment} from '../../livraisons/repository/livraisons-shipment.repository'
import pool from '../../../config/database'
import {repoCreateNextVersion,publishVersionTx} from './versions.repository'
import {planBalance,saveReview} from './client-plans.repository'

const url=new URL(process.env.DATABASE_URL||'postgres://localhost/off')
const enabled=process.env.CERP_PLAN_TEST==='1'&&url.hostname==='127.0.0.1'&&url.pathname==='/cerp_test'&&url.username==='cerp_e2e'
const source='23000000-0000-4000-8000-000000000001'
const piece='21000000-0000-4000-8000-000000000001'
const audit={user_id:1,ip:null,user_agent:null,device_type:null,os:null,browser:null,path:null,page_key:null,client_session_id:null}

describe.skipIf(!enabled)('Publication du plan client sur la base isolée',()=>{
 it.each(["APPLICABLE", "INCOMPLETE", "MISSING"])("finalise la fiche et rend compte de la gamme %s", async status => {
   const tx = await pool.connect()
   try {
     await tx.query("BEGIN")
     await tx.query("SET LOCAL ROLE cerp_app")
     const plan = await repoCreateNextVersion(piece,source,{
       indice:"A", plan_version:"02BT", sans_version:false, client_requirement_confirmed:true, raison_changement:"Nouveau fichier client",
     }, audit,tx)
     const gamme = (await tx.query("SELECT id FROM public.gammes WHERE piece_technique_version_id=$1", [plan.id])).rows[0].id
     const input = {expected_updated_at:plan.updated_at, expected_applicable_version_id:source}
     await expect(finalizeVersionTx(tx,piece,plan.id,{...input,expected_applicable_version_id:null},audit)).rejects.toThrow(/changé/)
     if (status === "MISSING") {
       await tx.query("UPDATE public.gammes SET statut='OBSOLETE',is_current=false WHERE id=$1",[gamme])
     } else if (status === "APPLICABLE") {
       await tx.query("UPDATE public.pieces_techniques_operations SET type_operation='CONTROLE',numero_programme='001',programme_ponctuel='002' WHERE gamme_id=$1",[gamme])
       await tx.query("SAVEPOINT before_publish")
       await expect(finalizeVersionTx(tx,piece,plan.id,input,audit)).rejects.toThrow(/Importez/)
       await tx.query("ROLLBACK TO before_publish")
       expect((await tx.query("SELECT statut FROM public.gammes WHERE id=$1",[gamme])).rows[0].statut).toBe("BROUILLON")
     }
     await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by)
       SELECT document_id,'PIECE_TECHNIQUE_VERSION',$1,'PLAN_CLIENT',1 FROM public.ged_document_links WHERE entity_id='901' AND link_role='PORTAL_SOL29' LIMIT 1`,[plan.id])
     const result = await finalizeVersionTx(tx,piece,plan.id,input,audit)
     expect(result.version.statut).toBe("APPLICABLE")
     expect(result.gamme_status).toBe(status)
     expect(result.gamme_id).toBe(status === "MISSING" ? null : gamme)
     expect(result.blockers.length > 0).toBe(status === "INCOMPLETE")
     expect((await tx.query("SELECT statut FROM public.gammes WHERE id=$1",[gamme])).rows[0].statut)
       .toBe(status === "MISSING" ? "OBSOLETE" : status === "INCOMPLETE" ? "BROUILLON" : "APPLICABLE")
   } finally { await tx.query("ROLLBACK"); tx.release() }
 },20000)
 it("demande l’impact sans indice et ne génère pas de version fictive",async()=>{
   const tx=await pool.connect()
   try {
     await tx.query("BEGIN")
     await tx.query("SET LOCAL ROLE cerp_app")
     const input={indice:"NA",sans_indice:true,sans_version:true,client_requirement_confirmed:true as const,raison_changement:"Essai plan sans indice"}
     await expect(repoCreateNextVersion(piece,source,input,audit,tx)).rejects.toThrow(/impact/)
     const first=await repoCreateNextVersion(piece,source,{...input,technical_impact:true},audit,tx)
     expect(first.code_metier).not.toMatch(/-V[0-9]/)
     await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by)
       SELECT document_id,'PIECE_TECHNIQUE_VERSION',$1,'PLAN_CLIENT',1 FROM public.ged_document_links WHERE entity_id='901' AND link_role='PORTAL_SOL29' LIMIT 1`,[first.id])
     const balance=await planBalance(tx,piece,first.id)
     await saveReview(tx,piece,first.id,{action:"review",lines:{},jobs:{},fingerprint:balance.fingerprint},1)
     await publishVersionTx(tx,piece,first.id,{date_application:null,commentaire_validation:null},audit)
     for(const impact of [true,false]){
       const next=await repoCreateNextVersion(piece,first.id,{...input,technical_impact:impact,sans_version:false,plan_version:impact?"02":"1"},audit,tx)
       expect(next.change_level).toBe(impact?"MAJOR":"MINOR")
     }
   } finally {await tx.query("ROLLBACK");tx.release()}
 },20000)
 for(const mode of ["publish","finalize"]) for(const indice of ['A','B']) it("conserve l’identité et les codes historiques · "+indice+" · "+mode,async()=>{
  const tx=await pool.connect()
  try{
   await tx.query('BEGIN')
   await tx.query("SET LOCAL ROLE cerp_app")
   const plan=await repoCreateNextVersion(piece,source,{indice,plan_version:'02BT',sans_version:false,client_requirement_confirmed:true,raison_changement:"Nouveau fichier client"},audit,tx)
   expect(plan.change_level).toBe(indice==='A'?'MINOR':'MAJOR')
   await expect(repoCreateNextVersion(piece,source,{indice,plan_version:'02BT',sans_version:false,client_requirement_confirmed:true,raison_changement:"Double clic"},audit,tx)).rejects.toThrow(/brouillon/)
   expect(plan.version_interne).toBeNull()
   expect(plan.plan_version).toBe('02BT')
   const publish = async () => {
     if (mode === "publish") return publishVersionTx(tx,piece,plan.id,{date_application:null,commentaire_validation:null},audit)
     await tx.query("SAVEPOINT finalization")
     try {
       return await finalizeVersionTx(tx,piece,plan.id,{
         expected_updated_at:plan.updated_at,expected_applicable_version_id:source
       },audit)
     } catch (error) {
       // A failed HTTP request rolls back its complete transaction, including any gamme publication.
       await tx.query("ROLLBACK TO finalization")
       throw error
     } finally { await tx.query("RELEASE finalization") }
   }
   await expect(publish()).rejects.toThrow(/Importez/)
   await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by)
     SELECT document_id,'PIECE_TECHNIQUE_VERSION',$1,'PLAN_CLIENT',1 FROM public.ged_document_links WHERE entity_id='901' AND link_role='PORTAL_SOL29' LIMIT 1`,[plan.id])
   if(indice==='B'){
     await expect(publish()).rejects.toThrow(/bilan/)
     const article="22000000-0000-4000-8000-000000000001"
     const order=9290001
     const lot=(await tx.query("INSERT INTO public.lots(lot_code,article_id,piece_technique_version_id,lot_status) VALUES('PLAN-LOT',$1,$2,'LIBERE') RETURNING id",[article,source])).rows[0].id
     const level=(await tx.query("INSERT INTO public.stock_levels(article_id,warehouse_id,location_id,unit_id,qty_total) SELECT $1,warehouse_id,location_id,unit_id,60 FROM public.stock_levels LIMIT 1 RETURNING id",[article])).rows[0].id
     const batch=(await tx.query("INSERT INTO public.stock_batches(stock_level_id,batch_code,qty_total,lot_id) VALUES($1,'PLAN-LOT',60,$2) RETURNING id",[level,lot])).rows[0].id
     const line=(await tx.query("INSERT INTO public.commande_ligne(commande_id,article_id,piece_technique_id,piece_technique_version_id,quantite) VALUES($1,$2,$3,$4,70) RETURNING id",[order,article,piece,source])).rows[0].id
     const jobs=await tx.query(`INSERT INTO public.ordres_fabrication(numero,piece_technique_id,technical_preparation)
       SELECT 'OF-PLAN-'||n,$1,jsonb_build_object('selected_version_id',$2::text) FROM generate_series(1,4) n RETURNING id::text`,[piece,source])
     const [ongoing,paused,restarted,stopped]=jobs.rows.map(j=>j.id)
     const balance=await planBalance(tx,piece,plan.id)
     const checked=await saveReview(tx,piece,plan.id,{action:"review",lines:{[line]:"switch"},jobs:{[ongoing]:"continue",[paused]:"pause",[restarted]:"restart",[stopped]:"stop"},fingerprint:balance.fingerprint},1)
     const agreed=await saveReview(tx,piece,plan.id,{action:"agree",date:"2026-01-01",note:"Accord fictif",proof:null,included:[ongoing],orders:{[order]:40},ceiling:50,fingerprint:checked.fingerprint},1)
     expect(agreed.agreements).toHaveLength(1)
     const grant=agreed.agreements[0].id
     expect(balance.lots[0]?.qty).toBe(60)
     await publish()
     expect((await tx.query("SELECT decision FROM public.plan_of_actions WHERE of_id=$1",[paused])).rows[0].decision).toBe("pause")
     expect((await tx.query("SELECT technical_preparation->>'selected_version_id' AS piece_technique_version_id FROM public.ordres_fabrication WHERE id=$1",[restarted])).rows[0].piece_technique_version_id).toBe(plan.id)
     await tx.query("INSERT INTO public.of_output_lots(of_id,lot_id,qty_ok,created_by,updated_by) VALUES($1,$2,5,1,1)",[ongoing,lot])
     expect((await tx.query("SELECT qty::int FROM public.plan_lot_limits WHERE agreement_id=$1 AND lot_id=$2",[grant,lot])).rows[0].qty).toBe(65)
     const pos:Position={article_id:article,lot_id:lot,stock_batch_id:null,qty_available:60,compatible_version_ids:[source],stock_scope:"NEW"}
     await readAllowances(tx,order,[pos],true)
     expect(pos.allowances?.find(x=>x.target_id===plan.id)?.order_left).toBe(40)
     const reserve=(await tx.query(`INSERT INTO public.stock_reservations(article_id,location_id,lot_id,stock_batch_id,commande_ligne_id,qty_reserved,source_type,source_id,status,created_by,updated_by)
       VALUES($1,'10000000-0000-4000-8000-000000000001',$2,$5,$3,30,'COMMANDE',$4,'ACTIVE',1,1) RETURNING id`,[article,lot,line,String(order),batch])).rows[0].id
     const reuse={lineId:line,sourceVersion:source,targetVersion:plan.id,articleId:article,batchId:batch,lotId:lot,scope:"NEW",quantity:30,reservationIds:[reserve]}
     const link=()=>linkDeliveryReuse(tx,reuse)
     await expect(checkOrderPlans(tx,order)).rejects.toThrow(/remplacer/)
     await tx.query("SAVEPOINT split_holds")
     await tx.query("UPDATE public.stock_reservations SET qty_reserved=18 WHERE id=$1",[reserve])
     const second=(await tx.query(`INSERT INTO public.stock_reservations(article_id,location_id,lot_id,stock_batch_id,commande_ligne_id,qty_reserved,source_type,source_id,status,created_by,updated_by)
       SELECT article_id,location_id,lot_id,stock_batch_id,commande_ligne_id,12,'COMMANDE_LIGNE',commande_ligne_id::text,status,created_by,updated_by
       FROM public.stock_reservations WHERE id=$1 RETURNING id`,[reserve])).rows[0].id
     const split=()=>linkDeliveryReuse(tx,{...reuse,reservationIds:[reserve,second]})
     await split()
     await split()
     await readAllowances(tx,order,[pos])
     expect(pos.allowances?.[0]?.order_left).toBe(10)
     expect((await tx.query("SELECT count(*)::int AS n FROM public.plan_reservations WHERE agreement_id=$1",[grant])).rows[0].n).toBe(2)
     await tx.query("UPDATE public.stock_reservations SET qty_reserved=29 WHERE id=$1",[reserve])
     await expect(split()).rejects.toMatchObject({code:"PLAN_LIMIT"})
     await tx.query("ROLLBACK TO split_holds")
     await tx.query("SAVEPOINT exceeds")
     await tx.query("UPDATE public.plan_agreements SET ceiling=29 WHERE id=$1",[grant])
     await expect(link()).rejects.toMatchObject({code:"PLAN_LIMIT"})
     await tx.query("ROLLBACK TO exceeds")
     await link()
     await link()
     expect((await tx.query("SELECT agreement_id FROM public.plan_reservations WHERE reservation_id=$1",[reserve])).rows).toEqual([{agreement_id:grant}])
     await readAllowances(tx,order,[pos])
     expect(pos.allowances?.[0]?.order_left).toBe(10)
     const reserved=await planBalance(tx,piece,plan.id)
     await expect(saveReview(tx,piece,plan.id,{action:"agree",id:grant,revision:1,date:"2026-01-01",note:"Réduction",proof:null,included:[],orders:{[order]:20},ceiling:50,fingerprint:reserved.fingerprint},1)).rejects.toThrow(/déjà réservées/)
     await tx.query("SAVEPOINT cancellation")
     await tx.query("UPDATE public.stock_reservations SET status='RELEASED',released_by=1,released_at=now(),release_reason='Essai' WHERE id=$1",[reserve])
     await readAllowances(tx,order,[pos])
     expect(pos.allowances?.[0]?.order_left).toBe(40)
     await readAllowances(tx,9290002,[pos])
     expect(pos.allowances).toEqual([])
     await tx.query("ROLLBACK TO cancellation")
     const bl=(await tx.query("INSERT INTO public.bon_livraison(numero,client_id,commande_id) VALUES('E2E-PLAN','901',$1) RETURNING id",[order])).rows[0].id
     const shipmentLine=(await tx.query("INSERT INTO public.bon_livraison_ligne(bon_livraison_id,commande_ligne_id,quantite,designation,ordre) VALUES($1,$2,30,'Pièce fictive',1) RETURNING id",[bl,line])).rows[0].id
     await tx.query("INSERT INTO public.bon_livraison_ligne_allocations(bon_livraison_ligne_id,article_id,lot_id,reservation_id,quantite,stock_level_id,stock_batch_id,location_id,magasin_id,emplacement_id) VALUES($1,$2,$3,$4,30,$5,$6,'10000000-0000-4000-8000-000000000001','25000000-0000-4000-8000-000000000001',900001)",[shipmentLine,article,lot,reserve,level,batch])
     await checkOrderPlans(tx,order)
     await assertPlanShipment(tx,bl)
     const current=await planBalance(tx,piece,plan.id)
     const removed=await saveReview(tx,piece,plan.id,{action:"revoke",id:agreed.agreements[0].id,revision:1,fingerprint:current.fingerprint},1)
     expect(removed.agreements[0].revoked_at).toBeTruthy()
     await expect(link()).rejects.toMatchObject({code:"PLAN_LIMIT"})
     expect(removed.affected[0].qty).toBe(30)
     await expect(checkOrderPlans(tx,order)).rejects.toThrow(/remplacer/)
     await expect(assertPlanShipment(tx,bl)).rejects.toThrow(/non autorisé/)
     await readAllowances(tx,order,[pos])
     expect(pos.allowances).toEqual([])
   } else {
     await publish()
     const article="22000000-0000-4000-8000-000000000001"
     const order=9290001
     const lot=(await tx.query("INSERT INTO public.lots(lot_code,article_id,piece_technique_version_id,lot_status) VALUES('PLAN-LOT',$1,$2,'LIBERE') RETURNING id",[article,source])).rows[0].id
     const level=(await tx.query("INSERT INTO public.stock_levels(article_id,warehouse_id,location_id,unit_id,qty_total) SELECT $1,warehouse_id,location_id,unit_id,60 FROM public.stock_levels LIMIT 1 RETURNING id",[article])).rows[0].id
     const batch=(await tx.query("INSERT INTO public.stock_batches(stock_level_id,batch_code,qty_total,lot_id) VALUES($1,'PLAN-LOT',60,$2) RETURNING id",[level,lot])).rows[0].id
     const line=(await tx.query("INSERT INTO public.commande_ligne(commande_id,article_id,piece_technique_id,piece_technique_version_id,quantite) VALUES($1,$2,$3,$4,70) RETURNING id",[order,article,piece,plan.id])).rows[0].id
     const reserve=(await tx.query(`INSERT INTO public.stock_reservations(article_id,location_id,lot_id,stock_batch_id,commande_ligne_id,qty_reserved,source_type,source_id,status,created_by,updated_by)
       VALUES($1,'10000000-0000-4000-8000-000000000001',$2,$5,$3,30,'COMMANDE',$4,'ACTIVE',1,1) RETURNING id`,[article,lot,line,String(order),batch])).rows[0].id
     await linkDeliveryReuse(tx,{lineId:line,sourceVersion:source,targetVersion:plan.id,articleId:article,batchId:batch,lotId:lot,scope:"NEW",quantity:30,reservationIds:[reserve]})
     expect((await tx.query("SELECT FROM public.plan_reservations WHERE reservation_id=$1",[reserve])).rowCount).toBe(0)
     const bl=(await tx.query("INSERT INTO public.bon_livraison(numero,client_id,commande_id) VALUES('E2E-PLAN','901',$1) RETURNING id",[order])).rows[0].id
     const shipmentLine=(await tx.query("INSERT INTO public.bon_livraison_ligne(bon_livraison_id,commande_ligne_id,quantite,designation,ordre) VALUES($1,$2,30,'Pièce fictive',1) RETURNING id",[bl,line])).rows[0].id
     await tx.query("INSERT INTO public.bon_livraison_ligne_allocations(bon_livraison_ligne_id,article_id,lot_id,reservation_id,quantite,stock_level_id,stock_batch_id,location_id,magasin_id,emplacement_id) VALUES($1,$2,$3,$4,30,$5,$6,'10000000-0000-4000-8000-000000000001','25000000-0000-4000-8000-000000000001',900001)",[shipmentLine,article,lot,reserve,level,batch])
     await checkOrderPlans(tx,order)
     await assertPlanShipment(tx,bl)

     const origin=await tx.query("select l.piece_technique_version_id as v,b.qty_total::int as n from public.lots l join public.stock_batches b on b.lot_id=l.id where l.id=$1",[lot])
     expect(origin.rows).toEqual([{v:source,n:60}])
     const target=await tx.query("select piece_technique_version_id from public.commande_ligne where id=$1",[line])
     expect(target.rows[0].piece_technique_version_id).toBe(plan.id)
 }
   const row=(await tx.query("SELECT p.code_piece,a.code FROM public.pieces_techniques p JOIN public.articles a ON a.id=p.article_id WHERE p.id=$1",[piece])).rows[0]
   expect(row.code).toBe("ART-FAB-"+row.code_piece)
   expect(row.code).toMatch(/-V02BT$/)
   expect((await tx.query("SELECT count(*)::int AS n FROM public.plan_code_history WHERE owner_id=$1",[piece])).rows[0].n).toBe(2)
   expect((await tx.query("SELECT 1 FROM public.v_technical_stock_compatibility_832 WHERE stock_version_id=$1 AND target_version_id=$2",[source,plan.id])).rowCount).toBe(indice==="A"?1:0)
  }finally{await tx.query("ROLLBACK");tx.release()}
 },20000)
})
