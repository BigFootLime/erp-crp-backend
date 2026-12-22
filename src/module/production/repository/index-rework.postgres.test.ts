import { assertOfPrelaunchCancellationTx } from "./of-prelaunch-cancellation.repository";
import { applyReworkEstimate, readReworkSheet } from "./index-rework-route";
import { evaluateOfPreparation } from "./production-preparation.repository";
import { copyPieceOperationsToOf } from "../domain/of-generation";
import { createIndexReworkTx } from "./index-rework.repository";
import { synchronizeDraftChildrenTx } from "./preparation-children.repository";
import { seedProductionWorkbenchFixture,seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import pool from "../../../config/database";
import { randomUUID } from "node:crypto";
import { describe,expect,it } from "vitest";

const uri=new URL(process.env.DATABASE_URL || "postgres://127.0.0.1/off");
const isolated=process.env.CERP_WORKBENCH_POSTGRES_TEST==="1" &&
  process.env.CERP_E2E_ISOLATED==="1" && process.env.CERP_E2E_MANAGED_STACK==="1" &&
  uri.hostname==="127.0.0.1" && uri.port===process.env.CERP_E2E_DB_PORT &&
  uri.username==="cerp_e2e" && uri.pathname==="/cerp_test";
describe.skipIf(!isolated)("Reprise d’indice et nomenclature",()=>{
 it("préserve les reprises identifiées, retire seulement les sous-pièces réellement obsolètes",async()=>{
   const base=await seedProductionWorkbenchFixture();
   const tx=await pool.connect();
   try{
     await tx.query("BEGIN");
     const parent=base.ids[0];
     async function newChild(rework:boolean){
       const key=randomUUID();
       const row=await tx.query(`INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,quantite_lancee,statut,
         parent_of_id,root_of_id,generation_level,structure_path,quantity_per_parent,quantity_cumulative,
         technical_preparation,preparation_rules_version,created_by,updated_by)
         SELECT $2,client_id,article_id,piece_technique_id,13,'BROUILLON',id,root_of_id,1,$3,1,1,technical_preparation,preparation_rules_version,created_by,updated_by
         FROM public.ordres_fabrication WHERE id=$1 RETURNING id::int`,
         [parent,"T-"+key.slice(0,12),(rework?"index-rework/":"workbench/")+parent+"/"+key]);
       return row.rows[0].id;
     }
     const rework=await newChild(true);
     const obsolete=await newChild(false);
     await synchronizeDraftChildrenTx(tx,parent,base.audit.user_id!);
     const rows=await tx.query("SELECT id::int,statut FROM public.ordres_fabrication WHERE id=ANY($1::bigint[]) ORDER BY id",[[rework,obsolete]]);
     expect(rows.rows).toEqual([{id:rework,statut:"BROUILLON"},{id:obsolete,statut:"ANNULE"}]);
   }finally{await tx.query("ROLLBACK");tx.release()}
 },30000);

 it.each(["OLD","NEW"] as const)("prépare une reprise complète %s sans consommation partielle ou double",async scope=>{
   const f=await seedProductionWorkbenchFixture({indexImpact:true})
   const id=f.ids[0],version=randomUUID();
   await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise,created_at)
      VALUES($1,$2,'0',$3,'OBSOLETE',false,now()-interval '90 days',2,$3,$3,now()-interval '90 days')`,[version,f.piece,f.code+"-OLD"]);
   const one=await seedWorkbenchStock({...f,version},8,"LIBERE",{scope});
   const two=await seedWorkbenchStock({...f,version,code:f.code+"-2"},5,"LIBERE",{scope});
   const tx=await pool.connect();
   try{
     await tx.query("BEGIN")
     await tx.query("INSERT INTO public.stock_lot_trace_references(lot_id,reference_type,reference_value,created_by) VALUES($1,$2,'CAD-88',$3)",[one.lot,scope==="OLD"?"AFFAIRE":"OF",f.audit.user_id]);
     const positions=(await tx.query(`SELECT b.id,b.lot_id,b.qty_total::float8 qty,e.id::text src,e.magasin_id magasin
        FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id JOIN public.emplacements e ON e.location_id=s.location_id
        WHERE b.id=ANY($1::uuid[]) ORDER BY b.id`,[[one.batch,two.batch]])).rows;
     const args={id,gamme:f.gamme,article:f.article,sourceArticle:f.article,sourceVersion:version,targetVersion:f.version,positions,audit:f.audit,key:randomUUID(),minutes:90,reason:"Rectification et contrôle"};
     const child=await createIndexReworkTx(tx,args)
     expect(child.detail.total).toBe(13)
     expect(child.detail.needed).toBe(10)
     expect(child.detail.lots.find(l=>l.id===one.lot).refs).toContainEqual({type:scope==="OLD"?"AFFAIRE":"OF",value:"CAD-88"})
     expect(child.movements).toHaveLength(2)
     await synchronizeDraftChildrenTx(tx,id,f.audit.user_id!)
     await synchronizeDraftChildrenTx(tx,child.child,f.audit.user_id!)
     const saved=(await tx.query("SELECT parent_of_id::int parent,quantite_lancee::int qty,statut,technical_preparation->'index_rework'->'minutes' AS minutes FROM public.ordres_fabrication WHERE id=$1",[child.child])).rows[0]
     expect(saved).toMatchObject({parent:id,qty:13,statut:"BROUILLON",minutes:90})
     const sheet=await readReworkSheet(tx,id)
     expect(sheet?.numero).toBe(child.numero)
     expect(await readReworkSheet(tx,child.child)).toEqual(sheet)
     expect((await evaluateOfPreparation(tx,id)).items.find(i=>i.key==="stock_compatibility")?.status).toBe("BLOCKED")
     const actions=await evaluateOfPreparation(tx,child.child)
     expect(actions.items.find(i=>i.key==="material")?.status).toBe("NOT_REQUIRED")
     expect(actions.items.find(i=>i.key==="stock_compatibility")?.status).toBe("READY")
     await expect(assertOfPrelaunchCancellationTx(tx,child.child)).rejects.toMatchObject({status:409})
     await expect(assertOfPrelaunchCancellationTx(tx,child.child,[id,child.child])).rejects.toMatchObject({status:409})
     await copyPieceOperationsToOf(tx,{of_id:child.child,piece_technique_id:f.piece,gamme_id:f.gamme,excluded_operations:actions.sources.supplier_manufacturing_exclusions?.operations})
     await applyReworkEstimate(tx,child.child,sheet!.detail)
     const schedule=await tx.query("SELECT sum((tp+tf_unit*qte*coef*13)*60)::float8 minutes FROM public.of_operations WHERE of_id=$1",[child.child])
     expect(schedule.rows[0].minutes).toBeCloseTo(90,3)
     await expect(createIndexReworkTx(tx,{...args,key:randomUUID()})).rejects.toMatchObject({status:409})
     expect((await tx.query("SELECT count(*)::int n FROM public.stock_movements WHERE article_id=$1 AND source_document_type='OF_INDEX_REWORK' AND status='POSTED'",[f.article])).rows[0].n).toBe(2)
   }finally{await tx.query("ROLLBACK");tx.release()}
 },30000)
});
