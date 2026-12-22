import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import pool from "../../../config/database";
import { seedProductionWorkbenchFixture, seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import { repoRefuseIndex } from "./index-refusal.repository";
import { repoPreparationWorkbench } from "./production-preparation.repository";

const url = new URL(process.env.DATABASE_URL || "postgres://127.0.0.1/off");
const isolated = process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" &&
  process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  url.hostname === "127.0.0.1" && url.port === process.env.CERP_E2E_DB_PORT &&
  url.username === "cerp_e2e" && url.pathname === "/cerp_test";

describe.skipIf(!isolated)("Lots livrables sans changement technique", () => {
  it.each(["OLD","NEW"] as const)("reclasse tout le stock %s une seule fois après contrôle des droits et des quantités", async scope => {
    const f=await seedProductionWorkbenchFixture({indexImpact:false});
    const id=f.ids[0];
    const version=randomUUID();
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise,created_at)
      VALUES($1,$2,'0',$3,'OBSOLETE',false,now()-interval '90 days',2,$3,$3,now()-interval '90 days')`,[version,f.piece,f.code+"-OLD"]);
    const one=await seedWorkbenchStock({...f,version},8,"LIBERE",{scope});
    const two=await seedWorkbenchStock({...f,version,code:f.code+"-2"},5,"LIBERE",{scope});
    await pool.query("INSERT INTO public.stock_lot_trace_references(lot_id,reference_type,reference_value,created_by) VALUES($1,'MP_LOT','MPE-345',$2)",[one.lot,f.audit.user_id]);
    const before=await repoPreparationWorkbench(id)
    const cmd={disposition:"DIRECT" as const,version_id:version,reason:"Équivalence technique signée",visa:true as const,expected_updated_at:before.of.updated_at,
      source_hash:before.stock_hash,idempotency_key:randomUUID(),
      batches:[{id:one.batch,quantity:8},{id:two.batch,quantity:5}]};
    await expect(repoRefuseIndex(id,cmd,{...f.audit,user_role:"Production"})).rejects.toMatchObject({status:403});
    await expect(repoRefuseIndex(id,{...cmd,batches:cmd.batches.slice(0,1)},f.audit)).rejects.toMatchObject({status:409});
    const after=await repoRefuseIndex(id,cmd,f.audit);
    expect(after.of.quantite_lancee).toBe(before.of.quantite_lancee)
    await repoRefuseIndex(id,cmd,f.audit);
    expect(after.index_stock.find(v=>v.version_id===version)?.converted).toHaveLength(2);
    const check=await pool.query(`SELECT l.source_scope scope, l.piece_technique_version_id v, e.qty_contributed::int qty, b.qty_total::int total,
       EXISTS(SELECT FROM public.stock_lot_trace_references r WHERE r.lot_id=l.id AND r.reference_value='MPE-345') mp
       FROM public.stock_lot_genealogy_edges e JOIN public.lots l ON l.id=e.child_lot_id JOIN public.stock_batches b ON b.lot_id=l.id
       WHERE e.parent_lot_id=ANY($1::uuid[]) ORDER BY e.qty_contributed`,[[one.lot,two.lot]]);
    expect(check.rows).toEqual([5,8].map(qty=>({scope,v:f.version,qty,total:qty,mp:qty===8})));
    expect((await pool.query("SELECT count(*)::int n FROM public.stock_movements WHERE article_id=$1 AND source_document_type='OF_INDEX_CHANGE' AND status='POSTED'",[f.article])).rows[0].n).toBe(4);
  },30000);

  it("annule les deux mouvements et l’archivage si une autre position reste, puis archive les deux anciennes fiches",async()=>{
    const f=await seedProductionWorkbenchFixture({indexImpact:false})
    const article=randomUUID(), piece=randomUUID(),version=randomUUID(),code=f.code+"A0",id=f.ids[0]
    await pool.query(`INSERT INTO public.pieces_techniques(id,client_id,name_piece,code_piece,designation,statut,en_fabrication,root_piece_technique_id,version_number,piece_critique,commercial_scope)
      SELECT $1,client_id,$2,$2,'Ancienne pièce','ACTIVE',false,root_piece_technique_id,2,false,commercial_scope FROM public.pieces_techniques WHERE id=$3`,[piece,code,f.piece])
    await pool.query(`INSERT INTO public.articles(id,code,designation,article_type,piece_technique_id,unite,lot_tracking,is_active,article_category,stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
      VALUES($1,$2,'Ancien article','PIECE_TECHNIQUE',$3,'u',true,true,'fabrique',true,'piece_finie',$4,2,2,'VALIDE',true,1)`,[article,code,piece,f.article])
    await pool.query("INSERT INTO public.articles_fabrique(article_id,family_code,piece_technique_id) VALUES($1,'piece_finie',$2)",[article,piece])
    await pool.query("UPDATE public.pieces_techniques SET article_id=$2 WHERE id=$1",[piece,article])
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise,created_at)
      VALUES($1,$2,'0',$3,'OBSOLETE',false,now()-interval '90 days',1,$3,$3,now()-interval '90 days')`,[version,piece,code])
    const one=await seedWorkbenchStock({...f,article,version,code},8,"LIBERE",{scope:"OLD"})
    const before=await repoPreparationWorkbench(id)
    expect(before.index_stock.some(v=>v.version_id===version)).toBe(true)
    const cmd={disposition:"DIRECT" as const,version_id:version,reason:"Équivalence technique signée",visa:true as const,expected_updated_at:before.of.updated_at,
      source_hash:before.stock_hash,idempotency_key:randomUUID(),batches:[{id:one.batch,quantity:8}]}
    const blocker=randomUUID()
    await pool.query("INSERT INTO public.locations(id,warehouse_id,code,description) SELECT $1,warehouse_id,$2,'Exemple fictif' FROM public.stock_levels WHERE id=$3",[blocker,code+"-X",one.level])
    await pool.query(`INSERT INTO public.stock_levels(id,article_id,unit_id,warehouse_id,location_id,managed_in_stock,qty_total)
      SELECT $1,$2,unit_id,warehouse_id,$1,true,1 FROM public.stock_levels WHERE id=$3`,[blocker,article,one.level])
    await expect(repoRefuseIndex(id,cmd,f.audit)).rejects.toMatchObject({code:"ARTICLE_STOCK_PRESENT"})
    expect((await pool.query("SELECT qty_total::int qty FROM public.stock_batches WHERE id=$1",[one.batch])).rows[0].qty).toBe(8)
    expect((await pool.query("SELECT 1 FROM public.stock_lot_genealogy_edges WHERE parent_lot_id=$1",[one.lot])).rowCount).toBe(0)
    await pool.query("UPDATE public.stock_levels SET qty_total=0 WHERE id=$1",[blocker])
    const after=await repoRefuseIndex(id,{...cmd,source_hash:(await repoPreparationWorkbench(id)).stock_hash},f.audit)
    const saved=await pool.query("SELECT a.is_active,p.statut,a.archived_by FROM public.articles a JOIN public.pieces_techniques p ON p.article_id=a.id WHERE a.id=$1",[article])
    expect(saved.rows[0]).toMatchObject({is_active:false,statut:"OBSOLETE",archived_by:f.audit.user_id})
    expect(after.index_stock.find(v=>v.version_id===version)?.converted).toHaveLength(1)
  },30000)
});
