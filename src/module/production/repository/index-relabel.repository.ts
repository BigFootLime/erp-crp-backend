import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { generateStockLotCode } from "../../../shared/codes/stock-lot-code.service";
import { roleHasStrictStockCapability } from "../../stock/domain/stock-rbac";
import { repoCreateMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import { archiveArticleWithinTransaction } from "../../stock/repository/stock-article-lifecycle.repository";
import type { AuditContext } from "./production.repository";

function conflict():never {
  throw new HttpError(409,"INDEX_CONVERSION_UNSAFE","Vérifiez les deux plans, l’équivalence technique et la disponibilité des lots. Aucun transfert effectué.");
}

type Position = {id:string;lot_id:string;qty:number;src:string;magasin:string};
type Version = {id:string;piece:string;article:string;unit:string;revision:number;current:boolean;status:string;impact:boolean|null;customer:string|null;scope:string|null};
type Context = {
  source:{version_id:string;article_id:string;piece_id:string};target:{version_id:string;article_id:string|null;piece_technique_id:string};
  positions:Position[];id:number;note:string;key:string;correlation:string;audit:AuditContext
};

// One child lot for each original lot, even when it has several stock positions.
// Keep identifiers, signed records and genealogy of the original lot immutable.
export async function relabelIndex(tx:PoolClient, ctx:Context) {
  const {audit,source,target,positions,note}=ctx;
  if (!audit.user_id || !roleHasStrictStockCapability(audit.user_role,"referential_manage"))
    throw new HttpError(403,"INDEX_CONVERSION_FORBIDDEN","Autorisation de gestion des articles requise.");
  const versions=(await tx.query<Version>(`
    SELECT v.id,p.id piece,a.id article,a.unite AS unit,a.row_version::int revision,
      v.is_current AS current,v.statut::text AS status,v.impact_interchangeabilite AS impact,
      p.client_id AS customer,p.commercial_scope AS scope
    FROM public.piece_technique_versions v JOIN public.pieces_techniques p ON p.id=v.piece_technique_id
    JOIN public.articles a ON a.id=p.article_id AND a.piece_technique_id=p.id
    WHERE v.id=ANY($1::uuid[]) AND p.deleted_at IS NULL AND a.is_active
      AND a.article_category='fabrique' AND a.lot_tracking AND a.stock_managed
    ORDER BY p.id,a.id,v.id FOR UPDATE OF p,a,v`,[[source.version_id,target.version_id]])).rows;
  const from=versions.find(v=>v.id===source.version_id);
  const to=versions.find(v=>v.id===target.version_id);
  if (!from || !to || from.customer!==to.customer || from.scope!==to.scope || from.article!==source.article_id || from.piece!==source.piece_id ||
      to.article!==target.article_id || to.piece!==target.piece_technique_id ||
      !["OBSOLETE","APPLICABLE"].includes(from.status) || from.unit!==to.unit || !to.current || to.status!=="APPLICABLE" || to.impact!==false ||
      (from.article===to.article && (from.current || from.status!=="OBSOLETE"))) conflict();

  const mappings = [];
  for (const lot of new Set(positions.map(r=>r.lot_id))) {
    const rows=positions.filter(p=>p.lot_id===lot);
    const total=rows.reduce((n,r)=>n+r.qty,0);
    if (!Number.isSafeInteger(total) || total<=0) conflict();
    const code=await generateStockLotCode(tx,"fabrique");
    const child=(await tx.query<{id:string}>(`
      INSERT INTO public.lots(article_id,lot_code,supplier_lot_code,received_at,manufactured_at,expiry_at,
        client_proprietaire_id,piece_technique_version_id,lot_status,notes,created_by,updated_by,
        origin_stock_scope,source_scope,stock_scope,mp_reference,tr_reference,material_properties)
      SELECT $2,$3,supplier_lot_code,received_at,manufactured_at,expiry_at,client_proprietaire_id,$4,
        'LIBERE',$5,$6,$6,COALESCE(origin_stock_scope,source_scope),source_scope,stock_scope,mp_reference,tr_reference,
        CASE WHEN jsonb_typeof(material_properties)='object' THEN material_properties - 'crp_lot_code' ELSE material_properties END
      FROM public.lots WHERE id=$1 AND article_id=$7 AND piece_technique_version_id=$8 AND lot_status='LIBERE'
        AND (expiry_at IS NULL OR expiry_at>CURRENT_DATE) AND NOT COALESCE(is_consumable_pack,false)
      RETURNING id`,[lot,to.article,code,to.id,note,audit.user_id,from.article,from.id])).rows[0];
    if (!child) conflict();
    await tx.query(`INSERT INTO public.stock_lot_trace_references(lot_id,reference_type,reference_value,created_by)
       SELECT $2::uuid,r.reference_type,r.reference_value,$3::int FROM public.stock_lot_trace_references r WHERE r.lot_id=$1
       UNION SELECT $2::uuid,'OF',o.numero,$3::int FROM public.of_output_lots ol JOIN public.ordres_fabrication o ON o.id=ol.of_id WHERE ol.lot_id=$1
       ON CONFLICT DO NOTHING`,[lot,child.id,audit.user_id]);
    const movements:string[]=[];
    const locations=new Map<string,number>();
    for (const row of rows) {
      const address=(await tx.query<{location_id:string}>(`SELECT e.location_id FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
        WHERE e.id=$1 AND e.magasin_id=$2 AND m.is_active AND e.allow_outbound AND e.allow_inbound AND e.is_active
        AND NOT e.is_scrap AND e.location_type NOT IN ('QUARANTINE','SCRAP') FOR SHARE OF e,m`,[row.src,row.magasin])).rows[0];
      if (!address) conflict();
      locations.set(address.location_id,(locations.get(address.location_id) ?? 0)+row.qty);
      for(const type of ["OUT","IN"] as const) {
        const key=ctx.key+":"+row.id+":"+type;
        const line=type==="OUT" ? {article_id:from.article,lot_id:lot,src_magasin_id:row.magasin,src_emplacement_id:Number(row.src)}
          : {article_id:to.article,lot_id:child.id,dst_magasin_id:row.magasin,dst_emplacement_id:Number(row.src)};
        const draft=await repoCreateMovement({movement_type:type,source_document_type:"OF_INDEX_CHANGE",
          source_document_id:String(ctx.id),reason_code:"INDEX_EQUIVALENT",notes:note,idempotency_key:key+":create",
          lines:[{...line,qty:row.qty}]},audit,{client:tx,trusted_source_flow:true});
        const posted=await repoPostMovement(draft.movement.id,{},audit,key+":post",tx);
        if(posted?.movement.status!=="POSTED")conflict();
        movements.push(draft.movement.id);
      }
    }
    await tx.query(`INSERT INTO public.stock_lot_genealogy_edges(parent_lot_id,child_lot_id,operation_type,qty_contributed,
      unit_code,stock_movement_id,correlation_id,created_by) VALUES($1,$2,'TRANSFORM',$3,$4,$5,$6,$7)`,
      [lot,child.id,total,to.unit,movements[0],ctx.correlation,audit.user_id]);
    const check=await tx.query(`SELECT b.lot_id,s.location_id,sum(b.qty_total)::float8 qty FROM public.stock_batches b
      JOIN public.stock_levels s ON s.id=b.stock_level_id
      WHERE b.lot_id=ANY($1::uuid[]) AND b.qty_total<>0 GROUP BY b.lot_id,s.location_id`,[[lot,child.id]]);
    if(check.rows.length!==locations.size || check.rows.some(r=>r.lot_id!==child.id || locations.get(r.location_id)!==r.qty))conflict();
    mappings.push({source:lot,target:child.id,total,movements});
  }
  if (from.article!==to.article) {
    const archived=await archiveArticleWithinTransaction(tx,from.article,{expected_row_version:from.revision,archive_piece_id:from.piece,reason:note,visa:true},audit);
    if (!archived) conflict();
  }
  return mappings;
}
