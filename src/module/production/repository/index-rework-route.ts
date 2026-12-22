import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

type Reader = Pick<PoolClient, "query">;
export type ReworkTicket = {
  key:string; total:number; needed:number; minutes:number; gamme:string; to:string;
  original:string; previous:string; target:string; code:string; designation:string;
  reason:string; client:string|null; lots:{id:string;quantity:number;lot_code:string;scope:string;mp_reference:string|null;
    tr_reference:string|null;orders:string[];refs:{type:string;value:string}[]}[];
};

export async function readReworkSheet(tx:Reader,id:number){
  return (await tx.query<{child:number;numero:string;statut:string;detail:ReworkTicket}>(`
    SELECT child.id::int AS child,child.numero,child.statut::text,child.technical_preparation->'index_rework' AS detail
    FROM public.ordres_fabrication child
    WHERE (child.parent_of_id=$1 OR child.id=$1) AND child.source_bom_line_id IS NULL
      AND child.structure_path='index-rework/'||child.parent_of_id||'/'||(child.technical_preparation#>>'{index_rework,key}')
      AND child.statut<>'ANNULE'
    ORDER BY child.id DESC LIMIT 1`,[id])).rows[0] ?? null;
}

function mismatch():never{
  throw new HttpError(409,"INDEX_REWORK_MISMATCH","La gamme, les quantités ou les sorties de reprise ont changé. Vérifiez le dossier de reprise.");
}

// Only server-issued tickets with a matching debit can substitute existing parts for raw material.
export async function verifyRework(tx:Reader,id:number,t:ReworkTicket,version:string|null,qty:number){
  if(t.to!==version || t.total!==qty || !Number.isSafeInteger(t.minutes) || t.minutes<1 || t.minutes>525600) mismatch();
  const proof=await tx.query(`SELECT 1 FROM public.ordres_fabrication o
    JOIN public.ordres_fabrication root ON root.id=o.parent_of_id
    WHERE o.id=$1 AND o.article_id=root.article_id AND o.piece_technique_id=root.piece_technique_id
      AND o.structure_path='index-rework/'||o.parent_of_id||'/'||$2::text AND o.source_bom_line_id IS NULL
      AND root.technical_preparation->>'index_rework_child'=o.id::text
      AND o.quantite_lancee=(SELECT SUM(m.qty) FROM public.stock_movements m
        WHERE m.source_document_type='OF_INDEX_REWORK' AND m.source_document_id=o.id::text AND m.status='POSTED'
        AND m.movement_type='OUT')`,[id,t.key]);
  if(!proof.rowCount)mismatch();
}

type Sources={gamme:{id:string}|null;components:unknown[];operations:{id:string;type_operation?:string|null}[];
  purchases:{id:string;type_achat:string}[];supplier_manufacturing_exclusions?:{operations:string[];purchases:string[]}};
export function reworkRoute<T extends Sources>(src:T,t:ReworkTicket):T{
  if(src.gamme?.id!==t.gamme || src.components.length) mismatch();
  const operations=src.operations.filter(op=>op.type_operation!=="DECOUPE");
  if(!operations.some(op=>!["CONTROLE","EMBALLAGE"].includes(op.type_operation??""))) mismatch();
  const prior=src.supplier_manufacturing_exclusions;
  return {...src,operations,purchases:src.purchases.filter(p=>p.type_achat!=="MATIERE"),
    supplier_manufacturing_exclusions:{
      operations:[...prior?.operations??[],...src.operations.filter(op=>op.type_operation==="DECOUPE").map(op=>op.id)],
      purchases:[...prior?.purchases??[],...src.purchases.filter(p=>p.type_achat==="MATIERE").map(p=>p.id)],
    }, index_rework_minutes:t.minutes};
}

// The estimate is for the complete batch. Retain the approved workstation, checks and
// packaging duration. Share minutes across the transformation steps, never per unit.
export async function applyReworkEstimate(tx:Reader,id:number,t:ReworkTicket){
  const result=await tx.query(`WITH work AS (
    SELECT o.id, count(*) OVER () AS n FROM public.of_operations o
    JOIN public.pieces_techniques_operations p ON p.id=o.source_piece_operation_id
    WHERE o.of_id=$1 AND p.gamme_id=$2 AND p.type_operation::text NOT IN ('DECOUPE','CONTROLE','EMBALLAGE')
      AND o.status='TODO'
  ) UPDATE public.of_operations op SET tp=round($3::numeric/(60*w.n),6),tf_unit=0,
    temps_total_planned=round($3::numeric/(60*w.n),6),temps_fabrication_planned=0
    FROM work w WHERE op.id=w.id`,[id,t.gamme,t.minutes]);
  if(!result.rowCount)mismatch();
}

// Recompute from the durable quality-backed allocations. Never count an attempted
// receipt or a line still waiting in quarantine. Serialise partial releases on the parent.
export async function reconcileReworkDemand(tx:Reader,child:number,actor:number){
  const row=(await tx.query<{id:number;needed:number;total:number;good:number;loss:number;status:string;remaining:number;current:string}>(`
    SELECT p.id::int,p.quantite_lancee::float8 AS remaining,p.statut AS status,
      p.technical_preparation->>'index_rework_child' AS current,
      (c.technical_preparation#>>'{index_rework,needed}')::float8 AS needed,c.quantite_lancee::float8 AS total,
      c.quantite_bonne::float8 AS good,c.quantite_rebut::float8 AS loss
    FROM public.ordres_fabrication c JOIN public.ordres_fabrication p ON p.id=c.parent_of_id
    WHERE c.id=$1 AND c.structure_path='index-rework/'||p.id||'/'||(c.technical_preparation#>>'{index_rework,key}')
    FOR UPDATE OF p`,[child])).rows[0];
  if(!row || row.current!==String(child) || row.remaining!==row.needed || row.status!=="BROUILLON") mismatch();
  const totals=(await tx.query<{released:number;delivery:number}>(`
    SELECT COALESCE(sum(a.quantity),0)::float8 AS released,
      COALESCE(sum((SELECT sum((dest->>'quantity')::numeric) FROM jsonb_array_elements(a.distribution->'destinations') dest
        WHERE dest->>'lane'='DELIVERY')),0)::float8 AS delivery
    FROM public.of_receipts r JOIN public.production_receipt_lane_assignments a ON a.receipt_id=r.id
    WHERE r.of_id=$1`,[child])).rows[0];
  if(totals.released>row.total || totals.delivery>row.needed || totals.delivery>totals.released)mismatch();
  if(totals.released<row.total && !(totals.released===row.good && row.good+row.loss===row.total))return;
  const stillNeeded=row.needed-totals.delivery;
  await tx.query(`UPDATE public.ordres_fabrication SET
    statut=CASE WHEN $2::numeric=0 THEN 'ANNULE'::of_status ELSE statut END,
    quantite_lancee=CASE WHEN $2::numeric=0 THEN quantite_lancee ELSE $2::numeric END,
    technical_preparation=(technical_preparation-'index_rework_child')||jsonb_build_object(
      'index_rework_completed',$3::int,'stock_reuse_quantity',COALESCE((technical_preparation->>'stock_reuse_quantity')::numeric,0)+$4::numeric),
    updated_at=clock_timestamp(),updated_by=$5 WHERE id=$1`,[row.id,stillNeeded,child,totals.delivery,actor]);
}
