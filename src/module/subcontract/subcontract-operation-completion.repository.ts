import { EXPLICIT_OPERATION_HOLD } from "../production/repository/operation-nc-scope";
import { HttpError } from "../../utils/httpError";
import { assertReceiptProcessingClosed } from "../receptions/repository/receipt-processing-guard";
import { appendSubcontractAudit } from "./subcontract-audit.repository";
import type { PoolClient } from 'pg';
import { reconcileCommandeForOf } from '../commande-client/repository/commande-production-milestone.repository';
import { repoInsertAuditLog } from '../audit-logs/repository/audit-logs.repository';
import { assertSubcontractOriginQuality, readSubcontractFlows } from './subcontract-flow.repository';
import { completedSubcontractEvidence } from './subcontract-operation-completion';
import {readSubcontractPredecessorsTx} from '../commande-fournisseur/repository/subcontract-purchase.repository';
import {provisionalServiceQuantity} from '../planning/domain/procurement-forecast';
import { enqueueProductionOfChanged, productionRealtimeActionFromAudit } from "../production/repository/production-realtime.repository";

type Db = Pick<PoolClient, 'query'>;

// An older finished OF may still show TODO after a sorted return. A GET can
// explain its physical shortage, but must never edit the historical record.
async function inspectCompletion(tx: Db, operationId: string, inspectOnly: boolean, settleDamage = false) {
  const operation = (await tx.query<{status:string;active:boolean;kind:string|null;target:number;of_id:number}>(`
    SELECT op.status::text AS status,o.quantite_lancee::float8 AS target,o.id::int AS of_id,
      (o.statut::text <> 'ANNULE' AND ($2::boolean OR o.statut::text <> 'CLOTURE') AND
        (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))) AS active,
      COALESCE(NULLIF(frozen.value->>'type_operation',''),source.type_operation::text) AS kind
    FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
    LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id
    LEFT JOIN LATERAL(SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
      WHERE value->>'phase'=op.phase::text LIMIT 1) frozen ON true
    WHERE op.id=$1::uuid ${inspectOnly ? "" : "FOR UPDATE OF op,o"}`,[operationId,inspectOnly])).rows[0];
  if (!operation || !operation.active || operation.kind !== 'SOUS_TRAITANCE' || ['CANCELLED','BLOCKED'].includes(operation.status)) return null;
  if ((await tx.query('SELECT 1 FROM public.subcontract_operation_completions WHERE operation_id=$1::uuid',[operationId])).rows.length) return null;
  // A net zero, a generic compensation or a deployment without the audited
  // review guard cannot substitute for explicit proof of a void local output.
  if ((await tx.query('SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=$1::uuid LIMIT 1',[operationId])).rows.length) {
    const installed=await tx.query("SELECT to_regprocedure('public.subcontract_local_output_reviewed(uuid)') IS NOT NULL AS installed");
    if (!installed.rows[0]?.installed || !(await tx.query("SELECT public.subcontract_local_output_reviewed($1::uuid) AS reviewed",[operationId])).rows[0]?.reviewed)
      return null;
  }
  if ((await tx.query(`SELECT 1 FROM public.subcontract_work_packages p
      WHERE p.of_operation_id=$1::uuid AND p.status='CANCELLED' AND EXISTS(
        SELECT 1 FROM public.subcontract_work_package_ledger e WHERE e.package_id=p.id) LIMIT 1`,[operationId])).rows.length) return null;
  const predecessors=await readSubcontractPredecessorsTx(tx,operationId);
  const target=provisionalServiceQuantity(operation.target,predecessors);
  if(predecessors.length&&!target.final)return null;
  const evidence = completedSubcontractEvidence(target.quantity, await readSubcontractFlows(tx, [operationId]), inspectOnly || settleDamage);
  if (!evidence) return null;
  if (evidence.isolatedQuantity) {
    // Older databases can still record the receipt. Leave the phase pending
    // there until both the physical isolation and the new guard are available.
    const installed = await tx.query(`SELECT
      to_regprocedure('public.subcontract_sorted_isolation(uuid,numeric,jsonb)') IS NOT NULL AS installed,
      ${EXPLICIT_OPERATION_HOLD} AS blocked
      FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id WHERE op.id=$1::uuid`, [operationId]);
    if (!installed.rows[0]?.installed || installed.rows[0].blocked) return null;
    const verified = await tx.query(
      "SELECT public.subcontract_sorted_isolation($1::uuid,$2::numeric,$3::jsonb)::float8 AS held",
      [operationId, evidence.quantity, JSON.stringify(evidence)],
    );
    if (verified.rows[0]?.held !== evidence.isolatedQuantity) return null;
  }
  return { operation, evidence };
}

export async function readSortedTreatmentBalances(tx:Db, ofId:number, includeHistorical:boolean) {
  const operations = (await tx.query<{
    id:string; phase:number; status:string; accepted:number|null; held:number|null
  }>(`SELECT op.id::text, op.phase, op.status::text, c.qty_good::float8 AS accepted,
        CASE WHEN c.evidence->>'completionKind'='SORTED_RETURN_V1'
          THEN (c.evidence->>'isolatedQuantity')::float8 END AS held
      FROM public.of_operations op
      LEFT JOIN public.subcontract_operation_completions c ON c.operation_id=op.id
      WHERE op.of_id=$1 AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
        AND EXISTS(SELECT 1 FROM public.subcontract_work_packages p WHERE p.of_operation_id=op.id AND p.status='CLOSED')
      ORDER BY op.phase,op.id`,[ofId])).rows;
  const balances: Array<{ operationId:string; phase:number; received:number; released:number; isolated:number; recorded:boolean }> = [];
  for (const op of operations) {
    if (op.held && op.accepted !== null) {
      balances.push({operationId:op.id,phase:op.phase,recorded:true,
        received:op.held+op.accepted, released:op.accepted, isolated:op.held});
    } else if (includeHistorical && op.status !== "DONE" && op.accepted === null) {
      const current = await inspectCompletion(tx,op.id,true);
      if (current?.evidence.isolatedQuantity) {
        const { quantity, isolatedQuantity } = current.evidence;
        balances.push({ operationId:op.id, phase:op.phase, recorded:false,
          received:quantity+isolatedQuantity, released:quantity, isolated:isolatedQuantity });
      }
    }
  }
  return { balances, pending:operations.filter(op => op.status !== "DONE") };
}

/** Caller owns the transaction and planning revision lock. Only the complete
 * conforming population can finish here. Local
 * declarations are never created, replaced, or silently counted twice. */
export async function syncClosedSubcontractOperationTx(tx: Db, operationId: string, actor: number, settleDamage = false) {
  const result = await inspectCompletion(tx,operationId,false,settleDamage);
  if (!result) return false;
  const { operation, evidence } = result;
  // Lock the current receipt decisions as well as the operation. A newer hold
  // must not race between the projection above and recording the proof.
  for (const returned of [...evidence.returns].sort((a,b)=>a.lotId.localeCompare(b.lotId))) {
    if (returned.released > 0) {
      await assertSubcontractOriginQuality(tx, { ...returned, receiptLineId: returned.receiptLineId!,
        quantity: returned.released, unit: evidence.unit });
    }
  }
  const end = (await tx.query<{at:string}>(`SELECT max(closed_at)::text AS at FROM public.subcontract_work_packages
    WHERE id=ANY($1::uuid[])`,[evidence.packageIds])).rows[0]?.at;
  if (!end || !evidence.departedAt) return false;
  const saved = (await tx.query(`INSERT INTO public.subcontract_operation_completions
      (operation_id,qty_good,unit,started_at,ended_at,recorded_by,evidence)
    VALUES($1::uuid,$2,$3,$4::timestamptz,$5::timestamptz,$6,$7::jsonb)
    ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id`,
    [operationId,evidence.quantity,evidence.unit,evidence.departedAt,end,actor,JSON.stringify(evidence)])).rows[0];
  if (!saved) return false;
  await tx.query(`UPDATE public.of_operations SET status='DONE'::public.of_operation_status,
    started_at=COALESCE(started_at,$2::timestamptz),ended_at=COALESCE(ended_at,$3::timestamptz),updated_at=now()
    WHERE id=$1::uuid`,[operationId,evidence.departedAt,end]);
  await repoInsertAuditLog({tx,user_id:actor,ip:null,user_agent:null,device_type:null,os:null,browser:null,
    body:{event_type:'ACTION',action:'SUBCONTRACT_OPERATION_COMPLETED',page_key:'subcontract',
      entity_type:'OF_OPERATION',entity_id:operationId,details:evidence}});
  if (evidence.returns.every(r => (r.stockedAsOutput ?? 0) === r.released)) {
    const finished = await tx.query(`UPDATE public.ordres_fabrication o SET statut='TERMINE',
      date_fin_reelle=COALESCE(date_fin_reelle,$2::timestamptz::date),updated_at=now(),updated_by=$3
      WHERE o.id=$1 AND o.statut IN('EN_COURS','EN_PAUSE') AND o.quantite_bonne=$4
        AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=o.id AND op.status::text NOT IN('DONE','CANCELLED')
          AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')))
        AND NOT EXISTS(SELECT 1 FROM public.subcontract_work_packages p JOIN public.of_operations op ON op.id=p.of_operation_id
          WHERE op.of_id=o.id AND p.status IN('OPEN','SENT')) RETURNING o.id`, [operation.of_id,end,actor,evidence.quantity]);
    if (finished.rowCount) {
      await reconcileCommandeForOf(tx, operation.of_id, actor);
      const audit = await repoInsertAuditLog({tx,user_id:actor,ip:null,user_agent:null,device_type:null,os:null,browser:null,
        body:{event_type:'ACTION',action:'production.of.update',page_key:'production',entity_type:'ordres_fabrication',
          entity_id:String(operation.of_id),details:{statut:'TERMINE',operation_id:operationId}}});
      if (audit) await enqueueProductionOfChanged(tx, { ofId: String(operation.of_id), auditId: audit.id,
        action: productionRealtimeActionFromAudit("production.of.update"), occurredAt: audit.created_at });
    }
  }
  return true;
}

export async function closeDeliveredTreatments(tx: Db, lineId: string, operationId: string, actor: number, reason: string) {
  const packages = (await tx.query<{ id: string; order_line_id: string }>(`
    SELECT p.id::text,p.supplier_order_line_id::text AS order_line_id FROM public.subcontract_work_packages p
    CROSS JOIN LATERAL (SELECT COALESCE(sum(qty) FILTER(WHERE event_type='ISSUE'),0) AS issued,
      COALESCE(sum(qty) FILTER(WHERE event_type='RETURN'),0) AS returned FROM public.subcontract_work_package_ledger
      WHERE package_id=p.id) cust
    WHERE p.of_operation_id=$2::uuid AND p.status='SENT' AND cust.issued=cust.returned AND cust.issued>=p.qty_planned
      AND EXISTS(SELECT 1 FROM public.reception_subcontract_origins origin
        JOIN public.subcontract_work_packages source ON source.id=origin.package_id
        WHERE source.of_operation_id=p.of_operation_id AND origin.receipt_line_id=$1::uuid)
    ORDER BY p.id FOR UPDATE OF p`, [lineId, operationId])).rows;
  for (const p of packages) {
    try { await assertReceiptProcessingClosed(tx, { orderLineId: p.order_line_id, closeTreatment:true }); }
    catch (error) {
      if (error instanceof HttpError && error.code === "RECEIPT_PROCESSING_OPEN") continue;
      throw error;
    }
    await tx.query(`UPDATE public.subcontract_work_packages SET status='CLOSED',row_version=row_version+1,closed_at=now(),
      closed_by=$2,close_reason=$3 WHERE id=$1::uuid`, [p.id, actor, reason]);
    await appendSubcontractAudit(tx, actor, "CLOSED", p.id, { reason });
  }
  await syncClosedSubcontractOperationTx(tx, operationId, actor);
}
