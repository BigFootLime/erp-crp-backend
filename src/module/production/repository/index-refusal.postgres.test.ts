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

describe.skipIf(!isolated)("Ancien indice refusé par le client", () => {
  it.each(["OLD","NEW"] as const)("isole tout le stock %s une seule fois après contrôle des droits et des quantités", async scope => {
    const f=await seedProductionWorkbenchFixture();
    const id=f.ids[0];
    const version=randomUUID();
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise,created_at)
      VALUES($1,$2,'0',$3,'OBSOLETE',false,now()-interval '90 days',2,$3,$3,now()-interval '90 days')`,[version,f.piece,f.code+"-OLD"]);
    const one=await seedWorkbenchStock({...f,version},8,"LIBERE",{scope});
    const two=await seedWorkbenchStock({...f,version,code:f.code+"-2"},5,"LIBERE",{scope});
    const dest = (await pool.query(`WITH target AS (
        INSERT INTO public.locations(warehouse_id,code,description)
        SELECT warehouse_id,$2,'Zone qualité fictive' FROM public.locations WHERE id=$1 RETURNING id)
      INSERT INTO public.emplacements(magasin_id,code,name,location_id,location_type,is_active,allow_inbound,is_scrap)
      SELECT e.magasin_id,$2,'Prison fictive',t.id,'QUARANTINE',true,true,false FROM public.emplacements e CROSS JOIN target t
      WHERE e.location_id=$1 RETURNING id::int,location_id`,[one.location,"Q-"+f.code])).rows[0];
    const before=await repoPreparationWorkbench(id);
    const warehouse=before.index_destinations.find(d=>Number(d.id)===dest.id)?.warehouse_id;
    if (!warehouse) throw Error("Destination manquante");
    const cmd={disposition:"REFUSAL" as const,version_id:version,reason:"Refus de démonstration",expected_updated_at:before.of.updated_at,
      source_hash:before.stock_hash,idempotency_key:randomUUID(),destinations:[{warehouse_id:warehouse,emplacement_id:dest.id}],
      batches:[{id:one.batch,quantity:8},{id:two.batch,quantity:5}]};
    await expect(repoRefuseIndex(id,cmd,{...f.audit,user_role:"Production"})).rejects.toMatchObject({status:403});
    await expect(repoRefuseIndex(id,{...cmd,destinations:[{warehouse_id:warehouse,emplacement_id:1}]},f.audit)).rejects.toMatchObject({status:409});
    await expect(repoRefuseIndex(id,{...cmd,batches:cmd.batches.slice(0,1)},f.audit)).rejects.toMatchObject({status:409});
    await expect(repoRefuseIndex(id,{...cmd,batches:cmd.batches.map(b=>({...b,quantity:b.quantity-1}))},f.audit)).rejects.toMatchObject({status:409});
    const after=await repoRefuseIndex(id,cmd,f.audit);
    const held=after.index_stock.find(v=>v.version_id===version)?.lots;
    expect(held).toHaveLength(2);
    expect(held).toEqual([expect.objectContaining({refusal:true,available:0}),expect.objectContaining({refusal:true,available:0})]);
    expect(after.of.quantite_lancee).toBe(before.of.quantite_lancee);
    await repoRefuseIndex(id,cmd,f.audit);
    await expect(repoRefuseIndex(id,{...cmd,reason:"Autre demande"},f.audit)).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"});
    const rows=(await pool.query(`SELECT b.qty_total::int qty, s.location_id,l.lot_status,l.piece_technique_version_id v
       FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id JOIN public.lots l ON l.id=b.lot_id
       WHERE b.lot_id=ANY($1::uuid[]) AND b.qty_total>0 ORDER BY b.qty_total`,[[one.lot,two.lot]])).rows;
    expect(rows).toEqual([5,8].map(qty=>({qty,location_id:dest.location_id,lot_status:"QUARANTAINE",v:version})));
    expect((await pool.query("SELECT count(*)::int n FROM public.stock_movements WHERE article_id=$1 AND source_document_type='OF_INDEX_REFUSAL' AND status='POSTED'",[f.article])).rows[0].n).toBe(2);
  },30000);
});
