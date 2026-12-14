import type { PoolClient } from "pg"
import {readOperationReadinessTx} from "./operation-readiness.repository"

type Db=Pick<PoolClient,"query">
type Limit={id:number;pieces:number;line:number;number:string;missing:number}

/** Keep the same reservation, quality, expiry and conversion rules in the
 * commercial promise and on the shop floor. A child shortfall also limits
 * how many complete parents the root can supply. */
export async function readOrderBlankLimits(tx:Db,orderId:number,lineId?:number) {
  const sources=(await tx.query<{
    id:number;root:number;line:number;number:string;quantity:number;root_quantity:number;factor:number;pending_complement:boolean
  }>(`WITH RECURSIVE tree AS (
    SELECT o.id, o.id AS root, o.commande_ligne_id AS line, o.numero AS number,
      o.quantite_lancee AS root_qty, 1::numeric AS factor, ARRAY[o.id] AS path
    FROM public.ordres_fabrication o JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
    WHERE l.commande_id=$1 AND ($2::bigint IS NULL OR l.id=$2) AND o.parent_of_id IS NULL
      AND o.statut NOT IN ('TERMINE','CLOTURE','ANNULE')
    UNION ALL
    SELECT child.id,t.root,t.line,t.number,t.root_qty,
      t.factor*COALESCE(NULLIF(child.quantity_per_parent,0),child.quantite_lancee/NULLIF(parent.quantite_lancee,0),1),
      t.path||child.id
    FROM tree t JOIN public.ordres_fabrication parent ON parent.id=t.id
    JOIN public.ordres_fabrication child ON child.parent_of_id=t.id
    WHERE child.statut NOT IN ('TERMINE','CLOTURE','ANNULE') AND NOT child.id=ANY(t.path)
  )
  SELECT t.id::int,t.root::int,t.line::int,t.number,o.quantite_lancee::float8 AS quantity,
    t.root_qty::float8 AS root_quantity,t.factor::float8,
    (comp.complement_of_id IS NOT NULL AND (o.technical_readiness IS DISTINCT FROM 'VALIDATED' OR
      NOT EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.of_id=t.id AND n.need_kind='MATIERE' AND n.superseded_at IS NULL))) AS pending_complement
  FROM tree t JOIN public.ordres_fabrication o ON o.id=t.id
  LEFT JOIN public.production_loss_complements comp ON comp.complement_of_id=t.id AND comp.loss_snapshot->>'basis'='BLANKS'
  WHERE comp.complement_of_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.of_material_needs n WHERE n.of_id=t.id AND n.need_kind='MATIERE' AND n.superseded_at IS NULL)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.technical_snapshot#>'{preparation_evidence,purchases}')='array'
      THEN o.technical_snapshot#>'{preparation_evidence,purchases}' ELSE '[]'::jsonb END) p WHERE p->>'type_achat'='MATIERE')
  ORDER BY t.id`,[orderId,lineId??null])).rows
  const limits=new Map<number,Limit>()
  for(const entry of sources) {
    if(entry.pending_complement){
      limits.set(entry.root,{id:entry.root,pieces:0,line:entry.line,number:entry.number,missing:entry.root_quantity})
      continue
    }
    const ready=await readOperationReadinessTx(tx,entry.id)
    const cuts=ready.operations.flatMap(op=>op.blanks?[op.blanks]:[])
    if(!cuts.length && !ready.missingMaterial.length)continue
    const capacity=cuts.length ? Math.min(...cuts.map(c=>c.coveredPieces)) : 0
    const pieces=Math.max(0,Math.floor(capacity/entry.factor+1e-9))
    if(pieces >= (limits.get(entry.root)?.pieces ?? entry.root_quantity))continue
    limits.set(entry.root,{id:entry.root,pieces,line:entry.line,number:entry.number,missing:entry.root_quantity-pieces})
  }
  return [...limits.values()]
}
