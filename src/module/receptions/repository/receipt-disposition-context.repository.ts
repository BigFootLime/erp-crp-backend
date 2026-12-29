import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { SUBCONTRACT_QUARANTINE_STOCK } from "./receipt-subcontract-stock-evidence";
import type { ReceiptDispositionContext, SubcontractReceiptOrigin } from "../types/receipt-disposition.types";

/** Shared with the write path: receiving-buffer pieces have not entered stock. */
export const PRE_STOCK_RECEIPT_PREDICATE = `r.lot_id=$1::uuid AND r.processing_policy='PIECES_CONTROLE_EMBALLAGE'
  AND (nc.reception_ligne_id=r.id OR nc.control_id IN(SELECT id FROM public.quality_control WHERE reception_ligne_id=r.id))
  AND NOT EXISTS(SELECT 1 FROM public.stock_movement_lines ml JOIN public.stock_movements m ON m.id=ml.movement_id WHERE ml.lot_id=r.lot_id AND m.status='POSTED')`;

export async function readReceiptDispositionContext(
  tx: Pick<PoolClient, "query">,
  ncId: string,
  lotId: string | null,
): Promise<ReceiptDispositionContext | null> {
  if (!lotId) return null;
  const result = await tx.query<ReceiptDispositionContext>(
    `SELECT r.id::text AS "receiptLineId",r.stock_unit AS unit,
    r.processing_reconciliation_required AS "reconciliationRequired",
    greatest(0,r.qty_received*COALESCE(r.stock_conversion_coef,1)
      -COALESCE((SELECT qty_released FROM public.quality_control WHERE reception_ligne_id=r.id ORDER BY control_date DESC,id DESC LIMIT 1),0)
      -COALESCE((SELECT sum(d.qty) FROM public.non_conformity_dispositions d JOIN public.non_conformity origin ON origin.id=d.non_conformity_id
        WHERE (origin.reception_ligne_id=r.id OR origin.control_id IN(SELECT id FROM public.quality_control WHERE reception_ligne_id=r.id))
          AND origin.status::text<>'CANCELLED' AND d.disposition_type IN('SCRAP','RETURN_SUPPLIER') AND d.stock_movement_id IS NULL),0))::float8 AS "remainingQty"
    FROM public.reception_fournisseur_lignes r JOIN public.non_conformity nc ON nc.id=$2::uuid
    WHERE ${PRE_STOCK_RECEIPT_PREDICATE} ORDER BY r.id`,
    [lotId, ncId],
  );
  // An ambiguous receipt must not silently choose one physical source.
  if (result.rows.length > 1)
    throw new HttpError(
      409,
      "RECEIPT_DISPOSITION_AMBIGUOUS",
      "La non-conformité est liée à plusieurs lignes de réception. Précisez son origine.",
    );
  return result.rows[0] ?? null;
}

/** Trace de l'isolement initial. N'autorise aucune sortie du tampon de réception. */
export async function readSubcontractReceiptOrigin(
  tx: Pick<PoolClient, "query">,
  ncId: string,
  lineId: string | null,
  lotId: string | null,
): Promise<SubcontractReceiptOrigin | null> {
  if (!lineId || !lotId) return null;
  const result = await tx.query<SubcontractReceiptOrigin>(
    `SELECT rf.id::text AS "receiptId", r.id::text AS "receiptLineId", r.line_no AS "lineNumber", rf.reception_no AS "receiptNumber",
           b.id::text AS "originId", issue.id::text AS "issueId",
           COALESCE(src.lot_code,'Encours '||f.numero||' · phase '||prev.phase::text) AS "issueLotCode",
           tr.lot_code AS "returnLotCode", b.quantity::float8 AS "originQty",
           COALESCE(nc.qty, CASE WHEN jsonb_typeof(e.details->'quantity')='number' THEN (e.details->>'quantity')::numeric END)::float8 AS "isolatedQty",
           COALESCE(NULLIF(nc.unite,''),e.details->>'unit',r.stock_unit) AS unit,
           (SELECT count(*)::int FROM public.subcontract_work_package_ledger prior
            WHERE prior.package_id=issue.package_id AND prior.event_type='ISSUE'
              AND (prior.created_at,prior.id)<=(issue.created_at,issue.id)) AS "issueSequence"
    FROM public.non_conformity nc
    JOIN public.reception_fournisseur_lignes r ON r.id=nc.reception_ligne_id
    JOIN public.receptions_fournisseurs rf ON rf.id=r.reception_id
    JOIN public.reception_processing_events e ON e.receipt_line_id=r.id
      AND e.event_type='${SUBCONTRACT_QUARANTINE_STOCK}'
      AND e.details->>'nonConformityId'=nc.id::text AND e.details->>'lotId'=nc.lot_id::text
    JOIN public.reception_subcontract_origins b ON b.receipt_line_id=r.id AND b.id::text=e.details->>'originId'
    JOIN public.subcontract_work_package_ledger issue ON issue.id=b.issue_event_id
      AND issue.package_id=b.package_id AND issue.event_type='ISSUE' AND issue.id::text=e.details->>'sourceIssueId'
    LEFT JOIN public.lots src ON src.id=issue.lot_id
    LEFT JOIN public.of_operations prev ON prev.id=issue.wip_predecessor_id
    LEFT JOIN public.ordres_fabrication f ON f.id=prev.of_id
    JOIN public.lots tr ON tr.id=r.lot_id AND tr.id::text=e.details->>'sourceLotId'
    WHERE nc.id=$1::uuid AND nc.reception_ligne_id=$2::uuid AND nc.lot_id=$3::uuid
    LIMIT 2`,
    [ncId, lineId, lotId],
  );
  const origin = result.rows[0];
  return result.rows.length === 1 && origin && origin.isolatedQty > 0 && origin.isolatedQty <= origin.originQty ? origin : null;
}
