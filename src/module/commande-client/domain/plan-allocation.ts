import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

export type Allowance = { id:string; revision:number; lot_id:string; target_id:string; order_left:number; lot_left:number; authorized_on:string }
export type Position = {article_id:string;lot_id:string|null;stock_batch_id:string|null;stock_scope:"OLD"|"NEW";qty_available:number;
  compatible_version_ids:string[];plan_label?:string|null;allowances?:Allowance[]}
type Request = {commande_ligne_id:number;piece_technique_version_id?:string|null;article_id:string|null;qty_ordered:number}

/** Validate already reserved stock as well as a fresh launch. */
export async function checkOrderPlans(db:PoolClient,order:number) {
  const blocked=await db.query(`SELECT cl.id FROM public.commande_ligne cl
    LEFT JOIN public.stock_reservations s ON s.commande_ligne_id=cl.id AND s.status='ACTIVE' AND s.qty_reserved>s.qty_consumed
    LEFT JOIN public.lots l ON l.id=s.lot_id
    LEFT JOIN public.plan_reservations pr ON pr.reservation_id=s.id
    LEFT JOIN public.plan_agreements a ON a.id=pr.agreement_id
    WHERE cl.commande_id=$1 AND (
      EXISTS(SELECT 1 FROM public.plan_reviews r JOIN public.piece_technique_versions t ON t.id=r.target_id
        WHERE t.statut IN ('APPLICABLE','OBSOLETE') AND r.decisions->'lines'->>cl.id::text='hold'
        AND NOT EXISTS(SELECT 1 FROM public.plan_reviews next JOIN public.piece_technique_versions v ON v.id=next.target_id
          WHERE next.decisions->'lines' ? cl.id::text AND v.statut IN ('APPLICABLE','OBSOLETE') AND v.created_at>t.created_at))
      OR a.revoked_at IS NOT NULL
      OR (s.id IS NOT NULL AND EXISTS(SELECT 1 FROM public.plan_reviews r WHERE r.target_id=cl.piece_technique_version_id)
        AND NOT EXISTS(SELECT 1 FROM public.v_technical_stock_compatibility_832 c
          WHERE c.stock_version_id=COALESCE(a.target_id,l.piece_technique_version_id) AND c.target_version_id=cl.piece_technique_version_id))
    ) LIMIT 1`,[order])
  if(blocked.rowCount) throw new HttpError(409,"PLAN_ON_HOLD","Commande en attente ou réservation à remplacer ou libérer après changement de plan.")
}

export async function readAllowances(db:PoolClient,order:number,positions:Position[],lock=false) {
  const lots=[...new Set(positions.map(p=>p.lot_id).filter(Boolean))]
  if(!lots.length)return
  if(lock) await db.query(`SELECT a.id FROM public.plan_agreements a JOIN public.plan_lot_limits l ON a.id=l.agreement_id
    WHERE l.lot_id=ANY($1::uuid[]) ORDER BY a.id FOR UPDATE OF a`,[lots])
  const result=await db.query<Allowance>(`SELECT a.id,a.revision,l.lot_id,c.target_version_id AS target_id,a.authorized_on::text,
    LEAST(COALESCE(a.ceiling-u.total,1e30),COALESCE((a.orders->>o.id::text)::numeric-u.ordered,1e30))::float8 AS order_left,
    (l.qty-u.by_lot)::float8 AS lot_left
    FROM public.plan_agreements a JOIN public.plan_lot_limits l ON a.id=l.agreement_id
    JOIN public.commande_client o ON o.id=$1::bigint AND o.client_id=a.client_id
    JOIN public.v_technical_stock_compatibility_832 c ON c.stock_version_id=a.target_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(used),0) total,coalesce(sum(used) FILTER(WHERE order_id=o.id),0) ordered,
      coalesce(sum(used) FILTER(WHERE lot_id=l.lot_id),0) by_lot FROM public.plan_usage WHERE agreement_id=a.id) u
    WHERE l.lot_id=ANY($2::uuid[]) AND a.revoked_at IS NULL AND (a.orders='{}'::jsonb OR a.orders ? o.id::text)
    ORDER BY a.authorized_on,a.id`,[String(order),lots])
  for(const p of positions)p.allowances=result.rows.filter(a=>a.lot_id===p.lot_id)
}

// A physical batch must be counted only once, even with overlapping grants.
export function allocatePlans<T extends Position>(requests:Request[],positions:T[],choices:Record<string,number>={}){
 const free=positions.map(p=>Number(p.qty_available))
 const spent=new Map<string,number>()
 const used=(key:string)=>spent.get(key)??0
 return requests.map(line=>{
   const target=line.piece_technique_version_id
   const proposed=choices[line.commande_ligne_id]
   const result={old_available_qty:0,new_available_qty:0,old_used_qty:0,new_used_qty:0,
     available_qty:0,available_used_qty:0,shortage_qty:0,proposed_production_qty:0,
     status:"NONE" as "NONE"|"PARTIAL"|"FULL"}
   const picks:Array<T & {quantity:number;commande_ligne_id:number;agreement_id?:string}>=[]
   const grants:Array<{id:string;revision:number;label:string;quantity:number;lot:string|null;date:string}>=[]
   const ceiling=new Map(spent)
   let demand=line.qty_ordered,authorized=0
   for(const exception of [true,false]){
     for(const [i,p] of positions.entries()){
       if(!line.article_id||p.article_id!==line.article_id||free[i]<=0)continue
       const compatible=!target||p.compatible_version_ids.includes(target)
       if(exception===compatible)continue
       let available=free[i]
       let grant:Allowance|undefined
       if(exception){
         for(const a of p.allowances??[]){
           if(a.target_id!==target)continue
           const lot=a.id+"/"+p.lot_id
           const max=Math.min(free[i],a.order_left-(ceiling.get(a.id)??0),a.lot_left-(ceiling.get(lot)??0))
           if(max<=0)continue
           available=max;grant=a
           ceiling.set(a.id,(ceiling.get(a.id)??0)+max)
           ceiling.set(lot,(ceiling.get(lot)??0)+max)
           break
         }
         if(!grant)continue
       }
       result.available_qty+=available
       result[p.stock_scope==="OLD"?"old_available_qty":"new_available_qty"]+=available
       const qty=Math.min(demand,available,grant&&proposed!==undefined?Math.max(0,proposed-authorized):Infinity)
       if(qty<=0)continue
       if(grant){
         const lot=grant.id+"/"+p.lot_id
         spent.set(grant.id,used(grant.id)+qty);spent.set(lot,used(lot)+qty)
         authorized+=qty
         grants.push({id:grant.id,revision:grant.revision,label:p.plan_label??"Ancien indice",quantity:qty,lot:p.lot_id,date:grant.authorized_on})
       }
       free[i]-=qty; demand-=qty
       result[p.stock_scope==="OLD"?"old_used_qty":"new_used_qty"]+=qty
       picks.push({...p,quantity:qty,commande_ligne_id:line.commande_ligne_id,agreement_id:grant?.id})
     }
   }
   if(proposed!==undefined && Math.abs(authorized-proposed)>1e-9)throw new HttpError(409,"PLAN_LIMIT","Quantité hors accord client.")
   result.available_used_qty=line.qty_ordered-demand
   result.shortage_qty=result.proposed_production_qty=Math.max(0,demand)
   result.status=demand<=1e-9?"FULL":result.available_used_qty>0?"PARTIAL":"NONE"
   return {summary:{...result,...(grants.length?{plan_grants:grants}: {})},picks}
 })
}
