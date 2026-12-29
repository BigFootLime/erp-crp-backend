import { expect, it } from "vitest";
import pool from "../config/database";
import { svcGetTraceabilityChain, svcSearchTraceability } from "../module/traceability/services/traceability-360.service";

// Run after the two UI flows in the same disposable SOL-05 stack.
it.runIf(process.env.CERP_E2E_MES_CHAIN==="1")("du BL aux barres et à la coulée, sans confondre réception et sortie",async()=>{
  const url = new URL(process.env.DATABASE_URL!);
  expect([process.env.CERP_E2E_ISOLATED,process.env.CERP_E2E_MANAGED_STACK,process.env.CERP_E2E_EMAIL_SINK]).toEqual(["1","1","1"]);
  expect([url.protocol,url.hostname,url.username,url.pathname,url.search,url.hash]).toEqual(["postgresql:","127.0.0.1","cerp_e2e","/cerp_test","",""]);
  expect(url.port).toBe(process.env.CERP_E2E_DB_PORT);
  expect(Number(url.port)).toBeGreaterThan(1024);
  try{
    const actor=(await pool.query(`SELECT id,role FROM public.users WHERE username='KEENAN' AND is_superadmin
      AND current_database()='cerp_test' AND current_user='cerp_e2e' AND to_regclass('public.cerp_local_dev_seeded') IS NULL`)).rows[0];
    expect(actor).toBeDefined();
    const bls=(await pool.query("SELECT id,numero FROM public.bon_livraison WHERE statut='SHIPPED' ORDER BY numero")).rows;
    expect(bls.map(b=>b.numero)).toEqual(["BL-26-000001","BL-26-000002"]);
    const scope={actorId:actor.id,role:actor.role,moduleGranted:true};
    const short=await svcSearchTraceability({...scope,term:"26-000001"});
    expect(short.hits.slice(0,2).map(hit=>hit.code)).toEqual(["BL-26-000001","RF-26-000001"]);
    for(const term of ["CCPU-RC-01","COULEE-RC-01"]){
      const match=await svcSearchTraceability({...scope,term});
      expect.soft(match.hits.map(hit=>hit.code)).toContain("MP-8000");
    }
    const document=(await pool.query("SELECT code FROM public.ged_documents WHERE class_key='RELEVE_CONTROLE' ORDER BY code LIMIT 1")).rows[0];
    const byCode=await svcSearchTraceability({...scope,term:document.code,types:["document"]});
    expect.soft(byCode.hits).toHaveLength(1);
    expect((await svcSearchTraceability({role:"Atelier",moduleGranted:true,term:document.code,types:["document"]})).hits).toEqual([]);
    if(byCode.hits[0]){
      const graph=await svcGetTraceabilityChain({...scope,seed:{type:"document",id:byCode.hits[0].id}});
      expect(graph.edges.some(edge=>edge.relation==="DOCUMENTED_BY"&&edge.evidence_ref&&edge.target===graph.seed.node_id)).toBe(true);
      expect(JSON.stringify(graph.seed)).not.toContain("storage_path");
    }
    for(const [index,bl] of bls.entries()){
      const graph=await svcGetTraceabilityChain({actorId:actor.id,role:actor.role,moduleGranted:true,
        seed:{type:"bon_livraison",id:bl.id},maxDepth:12});
      expect.soft(graph.edges.some(e=>e.source===graph.seed.node_id&&e.relation==="DOCUMENTED_BY"&&e.proof_level==="proven")).toBe(true);
      // A route factor is not the quantity of parts produced. Only show physical quantities with a unit.
      expect.soft(graph.edges.filter(edge=>edge.relation==="OF_OPERATION_OF" && edge.qty!==null).length).toBe(0);
      expect.soft([...new Set(graph.edges.filter(e=>e.qty!==null&&!e.unit).map(e=>e.relation))]).toEqual([]);
      expect.soft([...new Set(graph.nodes.filter(n=>n.qty!==null&&!n.unit).map(n=>n.type))]).toEqual([]);
      const codes=new Map(graph.nodes.map(n=>[n.node_id,n.code]));
      const edge=(from:string,relation:string,to:string)=>graph.edges.some(e=>e.proof_level==="proven"&&e.relation===relation&&codes.get(e.source)===from&&codes.get(e.target)===to);
      const article="MP-8000",bar=article+"-"+(index+1), lot=(n:number)=>"LOT-2026-00000"+n, order=(n:number)=>"OF-2026-00000"+n;
      expect(graph.nodes.find(n=>n.code===article)?.meta).toMatchObject({heat_number:"COULEE-RC-01",certificate_reference:"CCPU-RC-01"});
      expect(edge(article,"BAR_OF_LOT",bar)).toBe(true);
      expect(edge(bar,"BAR_CUT_FOR",order(index?4:1))).toBe(true);
      expect(edge(lot(index?4:1),"ALLOCATED_TO",bl.numero+"-001")).toBe(true);
      expect(edge(bl.numero+"-001","DELIVERY_LINE_OF",bl.numero)).toBe(true);
      for(const [source,product] of index?[[4,2],[3,3],[2,4]]:[[1,1]]){
        expect(edge(order(source),"PRODUCED_BY",lot(product))).toBe(true);
        if(index&&source>2)expect(edge(lot(product),"CONSUMED_BY",order(source-1))).toBe(true);
        expect.soft(graph.edges.some(e=>e.relation==="CONSUMED_BY"&&codes.get(e.source)===lot(product)&&codes.get(e.target)===order(source)),
          "Une entrée d’OF ne peut pas devenir une consommation").toBe(false);
      }
      expect.soft(graph.data_quality_issues.map(i=>i.code)).not.toContain("CYCLE_DETECTED");
    }
  }finally{await pool.end()}
},30000);
