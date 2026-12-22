import { roleHasOfCapability } from "../domain/of-rbac";
import { createIndexReworkTx } from "./index-rework.repository";
import { relabelIndex } from "./index-relabel.repository";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { roleHasStrictStockCapability } from "../../stock/domain/stock-rbac";
import { lockStockLaneTopology } from "../../stock/repository/stock-lane-routing.repository";
import { applyLotQualityTx } from "../../stock/repository/stock-lots.repository";
import { beginStockCommand, completeStockCommand, repoCreateMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import { readIndexDestinations, readIndexStock } from "./index-stock.repository";
import { assertPreparationMutable, evaluateOfPreparation, loadPreparationOrder, preparationAudit, repoPreparationWorkbench } from "./production-preparation.repository";
import type { AuditContext } from "./production.repository";
import type { IndexRefusal } from "../validators/production-workbench.validators";

function changed(): never {
  throw new HttpError(409, "INDEX_STOCK_CHANGED", "Les lots, réservations ou emplacements ont changé. Actualisez le stock avant de confirmer.");
}

type Position = { id:string; warehouse_id:string; level_id:string; batch_id:string; quantity:number; available:number; reserved:number; state:string };

export function canRefuseIndex(role?: string | null) {
  return (["movement_create","movement_post","lot_quality"] as const).every(right=>roleHasStrictStockCapability(role,right));
}

export async function repoRefuseIndex(id: number, input: IndexRefusal, audit: AuditContext) {
  // The endpoint also requires the OF quality decision capability. Access to
  // Production alone cannot confer Stock posting or lot quality permissions.
  if (!canRefuseIndex(audit.user_role))
    throw new HttpError(403, "STOCK_FORBIDDEN", "Le transfert exige les droits de transfert et de décision qualité.");
  await withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await lockStockLaneTopology(tx);
    const command = await beginStockCommand(tx, {audit, command_type:"LOT_QUALITY_CHANGE",
      idempotency_key: (input.disposition==="INDEX_REWORK"?"index-rework:":input.disposition==="DIRECT"?"index-direct:":"index-refusal:")+input.idempotency_key, request_payload: {id, input}});
    if (command.existing) return;
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    if (!of.version_id || of.technical_snapshot_sha256 || of.technical_preparation?.index_rework_child || of.technical_preparation?.index_rework) changed();
    await tx.query("SELECT public.fn_assert_of_not_covered_712($1)", [id]);
    const old = (await readIndexStock(tx, of.piece_technique_id, of.version_id)).find(v=>v.version_id === input.version_id);
    if (!old || old.same_index !== false || !["OBSOLETE","APPLICABLE"].includes(old.status)) changed();
    const positions: Position[] = old.lots;
    const expected = new Map(input.batches.map(b=>[b.id,b.quantity]));
    const addresses=input.disposition==="REFUSAL"?input.destinations:[];
    const targets = new Map(addresses.map(d=>[d.warehouse_id,String(d.emplacement_id)]));
    const warehouses = [...new Set(positions.map(b=>b.warehouse_id))];
    if (!positions.length || expected.size !== input.batches.length || expected.size !== positions.length ||
        (input.disposition==="REFUSAL" && (targets.size !== addresses.length || targets.size !== warehouses.length))) changed();
    const destinations = input.disposition==="REFUSAL" ? await readIndexDestinations(tx, warehouses, true) : [];
    const lots = await tx.query<{id:string; updated_at:string}>(`
      SELECT id,updated_at::text FROM public.lots
      WHERE article_id=$1 AND piece_technique_version_id=$2 ORDER BY id FOR UPDATE`, [old.article_id, old.version_id]);
    // Lock every positive position for this version, including non-managed
    // positions omitted from the screen. A partial hold would affect the whole lot.
    const all = await tx.query<{id:string; lot_id:string; level_id:string; qty:number; src:string; magasin:string}>(`
      SELECT b.id,b.lot_id,b.stock_level_id level_id,b.qty_total::float8 qty,e.id::text src,e.magasin_id magasin
      FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id
      LEFT JOIN public.emplacements e ON e.location_id=s.location_id AND e.is_active AND e.allow_outbound
        AND NOT e.is_scrap AND e.location_type NOT IN ('QUARANTINE','SCRAP')
      WHERE b.lot_id=ANY($1::uuid[]) AND b.qty_total<>0 ORDER BY s.id,b.id FOR UPDATE OF s,b`,
      [lots.rows.map(l=>l.id)]);
    if (all.rows.length!==positions.length || new Set(all.rows.map(r=>r.id)).size!==positions.length) changed();
    const evaluation = await evaluateOfPreparation(tx, id);
    if (evaluation.stock_hash !== input.source_hash) changed();
    const note = "PRISON · refus client · " + of.numero + " · ancien indice " + old.indice + " · " + input.reason;
    const movements:string[]=[];
    for (const row of all.rows) {
      const pos=positions.find(p=>p.batch_id===row.id);
      if (!pos || !row.src || row.level_id!==pos.level_id || row.lot_id!==pos.id ||
          pos.state!=="LIBERE" || pos.reserved!==0 || pos.quantity!==row.qty ||
          pos.available!==row.qty || row.qty!==expected.get(row.id)) changed();
    }
    if (input.disposition==="INDEX_REWORK") {
      if (!roleHasOfCapability(audit.user_role,"create") || !roleHasOfCapability(audit.user_role,"generate"))
        throw new HttpError(403,"INDEX_REWORK_FORBIDDEN","La reprise nécessite les droits de création et de génération des OF.");
      if (!of.article_id || input.routing_hash!==evaluation.source_hash || evaluation.sources.version?.effective===false ||
          evaluation.sources.components.length || evaluation.sources.version?.manufacturing_mode!=="SIMPLE" ||
          evaluation.sources.symmetric_finishing || evaluation.consolidation_id || !evaluation.sources.gamme ||
          !evaluation.sources.operations.some(op=>!["DECOUPE","CONTROLE","EMBALLAGE"].includes(op.type_operation??""))) changed();
      const result=await createIndexReworkTx(tx,{
        id,article:of.article_id,sourceArticle:old.article_id,sourceVersion:old.version_id,targetVersion:of.version_id,
        positions:all.rows,audit,key:command.key,minutes:input.minutes,reason:input.reason,
        gamme:evaluation.sources.gamme.id,
      });
      await preparationAudit(tx,audit,id,"production.preparation.stock.index-rework",result);
      await completeStockCommand(tx,{audit,command,command_type:"LOT_QUALITY_CHANGE",
        resource_type:"stock_movement",resource_id:result.movements[0],result_payload:result});
      return;
    }
    if (input.disposition==="DIRECT") {
      const maps=await relabelIndex(tx,{audit,source:old,target:{...of,version_id:of.version_id},positions:all.rows,
        id,key:command.key,correlation:command.correlation_id,note:"Équivalence technique · "+of.numero+" · ancien indice "+old.indice+" · "+input.reason});
      const result={from:old.version_id,to:of.version_id,maps,reason:input.reason,visa:audit.user_id};
      await preparationAudit(tx,audit,id,"production.preparation.stock.relabel",result);
      await completeStockCommand(tx,{audit,command,command_type:"LOT_QUALITY_CHANGE",
        resource_type:"stock_movement",resource_id:maps[0].movements[0],result_payload:result});
      return;
    }
    for (const row of all.rows) {
      const pos=positions.find(p=>p.batch_id===row.id)!;
      const dst=destinations.find(d=>d.warehouse_id===pos.warehouse_id && d.id===targets.get(pos.warehouse_id));
      if (!dst || dst.id===row.src) changed();
      const key=command.key+":"+row.id;
      const draft=await repoCreateMovement({movement_type:"TRANSFER",source_document_type:"OF_INDEX_REFUSAL",
        source_document_id:String(id),reason_code:"CLIENT_REFUSAL",notes:note,idempotency_key:key+":create",
        lines:[{article_id:old.article_id,lot_id:pos.id,qty:row.qty,src_magasin_id:row.magasin,
          src_emplacement_id:Number(row.src),dst_magasin_id:dst.magasin_id,dst_emplacement_id:Number(dst.id)}]},
        audit,{client:tx,trusted_source_flow:true});
      const posted=await repoPostMovement(draft.movement.id,{},audit,key+":post",tx);
      if (posted?.movement.status!=="POSTED") changed();
      movements.push(draft.movement.id);
    }
    const moved=new Set(positions.map(p=>p.id));
    for (const lot of lots.rows) {
      if (moved.has(lot.id) && !await applyLotQualityTx(tx,lot.id,
        {expected_updated_at:lot.updated_at,lot_status:"QUARANTAINE",reason:note},audit,command.correlation_id)) changed();
    }
    // A transfer can merge several positions into a single destination batch.
    // Confirm both the quantities and the final addresses before committing.
    const finalRows = await tx.query<{lot_id:string;location_id:string;qty:number}>(`
      SELECT b.lot_id, s.location_id, SUM(b.qty_total)::float8 qty
      FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id
      JOIN public.lots l ON l.id=b.lot_id
      WHERE b.lot_id=ANY($1::uuid[]) AND b.qty_total<>0 AND l.lot_status='QUARANTAINE'
      GROUP BY b.lot_id,s.location_id`,[[...moved]]);
    const totals = new Map<string,number>();
    for (const pos of positions) {
      const dst = destinations.find(d=>d.warehouse_id===pos.warehouse_id && d.id===targets.get(pos.warehouse_id));
      if (!dst) changed();
      const key = pos.id+":"+dst.location_id;
      totals.set(key,(totals.get(key) ?? 0)+pos.quantity);
    }
    if (totals.size!==finalRows.rows.length || finalRows.rows.some(r=>totals.get(r.lot_id+":"+r.location_id)!==r.qty)) changed();
    const result={from:old.version_id,to:of.version_id,lots:[...moved],movements,reason:input.reason};
    await preparationAudit(tx,audit,id,"production.preparation.stock.refusal",result);
    await completeStockCommand(tx,{audit,command,command_type:"LOT_QUALITY_CHANGE",
      resource_type:"stock_movement",resource_id:movements[0],result_payload:result});
  });
  return repoPreparationWorkbench(id);
}
