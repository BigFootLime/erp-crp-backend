import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { generateStockLotCode } from "../../../shared/codes/stock-lot-code.service";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import { repoCreateMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import type { AuditContext } from "../../stock/repository/stock.repository";
import { assertReturnSource, replayCustomerReturn, type CustomerReturnRequest, type CustomerReturnProof } from "../domain/customer-returns";
import { returnDestinations, returnHeader, returnSources } from "./customer-return-read.repository";
import { insertEvent } from "./delivery-events.repository";

async function lookup(tx: PoolClient, key: string) {
  return (await tx.query<Parameters<typeof replayCustomerReturn>[0]>(`
    SELECT r.id::text, r.delivery_id::text, r.allocation_id::text, r.actor_id::int, r.quantity::float8,
      r.reason, r.lot_id::text, l.lot_code, r.movement_id::text, m.movement_no
    FROM public.delivery_customer_returns r
    JOIN public.lots l ON l.id=r.lot_id JOIN public.stock_movements m ON m.id=r.movement_id
    WHERE r.idempotency_key=$1::uuid`, [key])).rows[0];
}

export async function receiveCustomerReturnTx(tx: PoolClient, request: CustomerReturnRequest, audit: AuditContext)
  : Promise<CustomerReturnProof & { replayed: boolean }> {
  if (!audit.user_id) throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  const actor = audit.user_id;
  // Same key (even on another delivery) resolves before any stock change. The BL lock then
  // serializes distinct keys across every allocation of the same line. Read sums AFTER locking.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('bl-return:'||$1::text,0))", [request.key]);
  const saved = await lookup(tx, request.key);
  if (saved) return replayCustomerReturn(saved, request, actor);
  const header = await returnHeader(tx, request.delivery_id, true);
  const locked = await tx.query<{ id: string }>(`SELECT m.id::text FROM public.bon_livraison_ligne b
    JOIN public.bon_livraison_ligne_allocations a ON a.bon_livraison_ligne_id=b.id
    JOIN public.stock_movement_lines ml ON ml.id=a.stock_movement_line_id
    JOIN public.stock_movements m ON m.id=ml.movement_id
    WHERE b.bon_livraison_id=$1::uuid AND a.id=$2::uuid FOR UPDATE OF a`,
    [request.delivery_id, request.allocation_id]);
  // Share the compensation workflow's advisory key. A reversal prepared first excludes the source,
  // while a return committed first makes the original shipment non-compensable.
  if (locked.rows[0]) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`stock-compensation:${locked.rows[0].id}`]);
    await tx.query("SELECT id FROM public.stock_movements WHERE id=$1::uuid FOR UPDATE", [locked.rows[0].id]);
  }
  const locations = await returnDestinations(tx, true);
  const source = assertReturnSource(header, request, locations.length, await returnSources(tx, request.delivery_id));
  const destination = locations[0];
  const id = randomUUID();
  const code = await generateStockLotCode(tx, source.category);
  const lot = (await tx.query<{ id: string }>(`
    INSERT INTO public.lots (article_id,lot_code,supplier_lot_code,received_at,manufactured_at,expiry_at,
      client_proprietaire_id,piece_technique_version_id,origin_stock_scope,source_scope,stock_scope,
      lot_status,lot_status_note,created_by,updated_by)
    SELECT l.article_id,$2,l.supplier_lot_code,now(),l.manufactured_at,l.expiry_at,l.client_proprietaire_id,
      l.piece_technique_version_id,'NEW','NEW','NEW','QUARANTAINE',$3,$4,$4 FROM public.lots l
    WHERE l.id=$1::uuid AND l.article_id=$5::uuid RETURNING id::text`, [source.lot_id, code,
    `Retour ${header.delivery_number} · lot ${source.lot_code} · contrôle qualité requis.`, actor, source.article_id])).rows[0];
  if (!lot) throw new HttpError(409, "CUSTOMER_RETURN_SOURCE_CHANGED", "Lot d’origine introuvable.");
  const key = `delivery-return:${id}`;
  const created = await repoCreateMovement({
    movement_type: "IN", source_document_type: "BON_LIVRAISON", source_document_id: header.delivery_id,
    reason_code: "CUSTOMER_RETURN", notes: `Retour ${header.delivery_number} · lot ${source.lot_code}`,
    idempotency_key: `${key}:create`, lines: [{ article_id: source.article_id, lot_id: lot.id,
      qty: request.quantity, unite: source.unit, dst_magasin_id: destination.magasin_id,
      dst_emplacement_id: destination.emplacement_id }],
  }, audit, { client: tx, trusted_source_flow: true });
  const result = await repoPostMovement(created.movement.id, {}, audit, `${key}:post`, tx);
  if (result?.movement.status !== "POSTED" || !result.movement.movement_no)
    throw new HttpError(409, "CUSTOMER_RETURN_NOT_POSTED", "Le mouvement du retour n’a pas pu être comptabilisé.");
  const movement = result.movement;
  await tx.query(`INSERT INTO public.delivery_customer_returns (
    id,delivery_id,line_id,allocation_id,origin_lot_id,original_movement_line_id,lot_id,movement_id,
    quantity,unit,reason,location_code,actor_id,idempotency_key,original_movement_id)
    VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9,$10,$11,$12,$13,$14::uuid,$15::uuid)`,
    [id,header.delivery_id,source.line_id,source.allocation_id,source.lot_id,source.movement_line_id,lot.id,
      movement.id,request.quantity,source.unit,request.reason,destination.code,actor,request.key,source.movement_id]);
  await tx.query(`INSERT INTO public.stock_lot_genealogy_edges(parent_lot_id,child_lot_id,operation_type,
    qty_contributed,unit_code,stock_movement_id,correlation_id,created_by)
    VALUES($1::uuid,$2::uuid,'SPLIT',$3,$4,$5::uuid,$6::uuid,$7)`,
    [source.lot_id,lot.id,request.quantity,source.unit,movement.id,id,actor]);
  const evidence = { return_id: id, delivery_id: header.delivery_id, delivery_number: header.delivery_number,
    line_id: source.line_id, allocation_id: source.allocation_id, origin_lot_id: source.lot_id,
    origin_lot_code: source.lot_code, original_movement_line_id: source.movement_line_id,
    movement_id: movement.id, movement_no: movement.movement_no, lot_id: lot.id, lot_code: code,
    lot_status: "QUARANTAINE", location_code: destination.code, quantity: request.quantity, unit: source.unit, reason: request.reason };
  await tx.query(`INSERT INTO public.stock_lot_event_log(lot_id,event_type,new_values,actor_user_id,correlation_id)
    VALUES($1::uuid,'CUSTOMER_RETURN_RECEIVED',$2::jsonb,$3,$4::uuid)`, [lot.id,JSON.stringify(evidence),actor,id]);
  await insertEvent(tx, { bon_livraison_id: header.delivery_id,
    event_type: "CUSTOMER_RETURN_RECEIVED", user_id: actor, new_values: evidence });
  return { id, lot_id: lot.id, lot_code: code, movement_id: movement.id, movement_no: result.movement.movement_no, replayed: false };
}

export async function receiveCustomerReturn(request: CustomerReturnRequest, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), tx => receiveCustomerReturnTx(tx, request, audit), {
    reconcileCommit: async (verifier, proof) => {
      const row = await lookup(verifier, request.key);
      if (!row) return "not_committed";
      return row.id === proof.id && row.movement_id === proof.movement_id && row.lot_id === proof.lot_id
        ? "committed" : "unknown";
    },
  });
}
