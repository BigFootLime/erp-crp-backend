import {it,expect} from "vitest"
import {allocatePlans} from "./plan-allocation"
const line={article_id:"piece",piece_technique_version_id:"B",commande_ligne_id:1,qty_ordered:100}
const grant={id:"ok",revision:1,lot_id:"1",target_id:"B",order_left:80,lot_left:90,authorized_on:"2026-01-01"}
const lot={article_id:"piece",lot_id:"1",stock_batch_id:"batch",stock_scope:"NEW" as const,qty_available:90,compatible_version_ids:["A"],allowances:[grant]}
const current={...lot,lot_id:"2",compatible_version_ids:["B"],qty_available:150,allowances:[]}
it("priorise A autorisé indépendamment de la provenance",()=>{
 const [plan]=allocatePlans([line],[current,lot])
 expect(plan.picks.map(p=>p.quantity)).toEqual([80,20])
 expect(plan.summary.available_qty).toBe(230)
})
it("accepte 50 A et 50 B, refuse 81 A",()=>{
 expect(allocatePlans([line],[current,lot],{1:50})[0].picks.map(p=>p.quantity)).toEqual([50,50])
 expect(()=>allocatePlans([line],[current,lot],{1:81})).toThrow(/accord/)
})
it("partage le plafond entre échéances et ne le transmet pas à C",()=>{
 const plans=allocatePlans([{...line,qty_ordered:60},line,{...line,piece_technique_version_id:"C"}],[lot,current])
 expect(plans[1].picks[0].quantity).toBe(20)
 expect(plans[2].summary.available_qty).toBe(0)
})
it("exclut A en dehors de l’accord",()=>{
 expect(allocatePlans([line],[{...lot,allowances:[]}])[0].summary.shortage_qty).toBe(100)
})
