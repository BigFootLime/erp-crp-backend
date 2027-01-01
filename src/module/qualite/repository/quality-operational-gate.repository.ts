// Canonical Quality 360 gate for operational writes (#616).
//
// This intentionally consumes the same pure eligibility evaluator as the
// Quality API and shipment gate.  It performs all reads through the caller's
// transaction, so a stock/production/finance write cannot commit against a
// stale quality decision.

import type { PoolClient } from "pg";
import { readSubcontractFinishedLotEvidence } from "../../receptions/repository/receipt-subcontract-stock-evidence";

import { HttpError } from "../../../utils/httpError";
import { assertCustomerReturnPosition } from "./customer-return-position";
import {
  assertQualityEligibility,
  evaluateQualityEligibility,
  type EligibilityTarget,
  type EligibilityVerdict,
  type QualityEligibilityPurpose,
} from "../domain/quality-release";

type Queryable = Pick<PoolClient, "query">;

export type OperationalQualityDecision = {
  purpose: QualityEligibilityPurpose;
  target: EligibilityTarget;
  /**
   * Reservations are commitments against the released quantity even before a
   * physical issue is posted.  Keeping this explicit prevents the audit
   * snapshot from pretending that a reservation is already consumed.
   */
  already_committed_qty: number;
  evaluated_at: string;
  evidence: {
    control_ids: string[];
    release_decision_ids: string[];
    derogation_ids: string[];
    receipt_admission_ids?: string[];
    receipt_portion_ids?: string[];
    subcontract_return_line_ids?: string[];
    historical_opening_movement_id?: string;
  };
};

const numeric = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Evaluates a physical lot under the lock held by the business command. A
 * missing control/release quantity remains a zero quantity except for the
 * documented stock sources whose posted quantities are authoritative.
 */
async function inspectOperationalLotQualityEligibility(params: {
  client: Queryable;
  lotId: string;
  qty: number;
  stockBatchId?: string | null;
  /** Physical movement/reservation unit when the caller has one. */
  unit?: string | null;
  purpose: QualityEligibilityPurpose;
  lockRows:boolean;
  receiptLineId?:string;
}): Promise<OperationalQualityDecision & {eligibility:EligibilityVerdict;evaluationTarget:EligibilityTarget;available:number}> {
  const lotRes = await params.client.query<{
    lot_code: string;
    lot_status: EligibilityTarget["lot_status"];
    article_unit: string | null;
    expiry_at: string | null;
    historical_material: boolean;
    historical_component: boolean;
    customer_return_quantity: string | null;
  }>(
    `
      SELECT lot.lot_code, lot.lot_status::text AS lot_status, article.unite AS article_unit, lot.expiry_at::text,
        (SELECT r.quantity::text FROM public.delivery_customer_returns r WHERE r.lot_id=lot.id) AS customer_return_quantity,
        (lot.origin_stock_scope='OLD' AND article.article_category='matiere') AS historical_material,
        (lot.origin_stock_scope='OLD' AND lot.source_scope='OLD'
         AND article.article_category='fabrique' AND article.article_type='PIECE_TECHNIQUE'
         AND lot.piece_technique_version_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM public.stock_reservations s
          JOIN public.of_component_requirements n ON n.id=s.of_component_requirement_id
          WHERE s.lot_id=lot.id AND s.status IN ('ACTIVE','CONSUMED')
            AND s.source_type='OF_COMPONENT' AND s.source_id=n.id::text AND s.of_id=n.consuming_of_id
            AND n.status<>'CANCELLED' AND n.component_kind='FABRICATED'
            AND n.component_piece_technique_version_id=lot.piece_technique_version_id
            AND n.component_article_id=lot.article_id AND s.article_id=lot.article_id
         )) AS historical_component
      FROM public.lots lot
      JOIN public.articles article ON article.id = lot.article_id
      WHERE lot.id = $1::uuid
      ${params.lockRows ? "FOR UPDATE" : ""}
    `,
    [params.lotId]
  );
  const lot = lotRes.rows[0] ?? null;
  if (!lot) throw new HttpError(409, "QUALITY_LOT_NOT_FOUND", "Le lot à contrôler est introuvable.");

  const controls = await params.client.query<{
    id: string;
    qty_released: string;
    qty_held: string;
    qty_consumed: string;
    unite: string | null;
    pending: boolean;
    trigger_type:string|null;
    reception_ligne_id:string|null;
  }>(
    `
      SELECT
        qc.id::text AS id,
        qc.qty_released::text AS qty_released,
        qc.qty_held::text AS qty_held,
        qc.qty_consumed::text AS qty_consumed,
        qc.unite,qc.trigger_type,qc.reception_ligne_id::text,
        (qc.validation_date IS NULL OR COALESCE(qc.verdict, 'EN_ATTENTE') = 'EN_ATTENTE') AS pending
      FROM public.quality_control qc
      WHERE (qc.lot_id = $1::uuid
         OR (qc.source_type = 'LOT' AND qc.source_id = $1::text))
        AND qc.status::text <> 'CANCELLED'
        -- A fully conforming BL check covers its allocation only. It cannot
        -- replace the lot-wide entitlement or erase a pending/adverse check.
        AND NOT COALESCE((
          qc.trigger_type = 'LOT_RELEASE' AND qc.delivery_allocation_id IS NOT NULL
          AND qc.status::text = 'VALIDATED' AND qc.validation_date IS NOT NULL
          AND qc.verdict = 'CONFORME' AND qc.qty_released = qc.qty_population
          AND qc.qty_held = 0 AND qc.qty_consumed = 0
          AND EXISTS (
            SELECT 1 FROM public.quality_control whole
            WHERE whole.lot_id = $1::uuid AND whole.delivery_allocation_id IS NULL
              AND whole.status::text <> 'CANCELLED' AND whole.unite = qc.unite
              AND (whole.control_date, whole.id) < (qc.control_date, qc.id)
          )
        ), false)
      ORDER BY qc.control_date DESC, qc.id DESC
      LIMIT 1
      ${params.lockRows ? "FOR UPDATE" : ""}
    `,
    [params.lotId]
  );
  // One lot release is an entitlement, not an additive vote. Use the newest
  // applicable control. Summing historical
  // controls for the same population would over-authorize physical stock.
  const controlIds = controls.rows.map((row) => row.id);
  // A later inspection of an allocation cannot enlarge the released quantity of a returned lot.
  // A new whole-lot check also cannot forget physical OUTs charged to previous controls.
  // Reserved/consumed stock commitments are added separately below; do not charge them twice.
  const returned = lot.customer_return_quantity != null ? (await params.client.query<{
    released: string; spent: string;
  }>(`SELECT COALESCE(CASE WHEN current_check.validation_date IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.quality_release_decision d WHERE d.quality_control_id=current_check.id
            AND d.object_type='LOT' AND d.object_id=r.lot_id::text AND d.decision IN ('FULL','PARTIAL')
            AND upper(trim(d.unite))=upper(trim(r.unit))
        ) THEN LEAST(current_check.qty_released,r.quantity) END,0)::text AS released,
        (SELECT COALESCE(sum(q.qty_consumed),0)::text FROM public.quality_control q WHERE q.lot_id=r.lot_id) AS spent
      FROM public.delivery_customer_returns r LEFT JOIN LATERAL (
        SELECT q.id,q.qty_released,q.validation_date FROM public.quality_control q
        WHERE q.lot_id=r.lot_id AND q.source_type='LOT' AND q.source_id=r.lot_id::text
          AND q.trigger_type='RECHECK' AND q.status::text<>'CANCELLED'
        ORDER BY q.control_date DESC,q.id DESC LIMIT 1
      ) current_check ON true WHERE r.lot_id=$1::uuid`,[params.lotId])).rows[0] : null;
  // A received MP sub-lot inherits the actual source control, bounded by the
  // packed portion. No synthetic control or duplicate release is created.
  const portion = !params.receiptLineId ? (await params.client.query<{
    id: string; source_lot_id: string; receipt_line_id: string; stock_quantity: number; admitted_quantity: number; unit: string; direct_consumed: number;
  }>(`SELECT p.id::text,p.source_lot_id::text,p.receipt_line_id::text,p.stock_quantity::float8,l.stock_unit AS unit,
      (SELECT sum(p2.stock_quantity) FROM public.reception_stock_portions p2 JOIN public.stock_movements m2 ON m2.id=p2.stock_movement_id WHERE p2.receipt_line_id=p.receipt_line_id AND m2.status='POSTED')::float8 AS admitted_quantity,
      COALESCE((SELECT sum(abs(sl.qty)) FROM public.stock_movement_lines sl JOIN public.stock_movements sm ON sm.id=sl.movement_id
        WHERE sl.lot_id=p.stock_lot_id AND sm.status='POSTED' AND sm.movement_type='OUT'
        AND sm.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
        AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=sm.id AND rev.status='POSTED')
        AND NOT EXISTS(SELECT 1 FROM public.of_material_consumptions mc WHERE mc.stock_movement_line_id=sl.id AND mc.reservation_id IS NOT NULL)),0)::float8 AS direct_consumed
    FROM public.reception_stock_portions p JOIN public.stock_movements m ON m.id=p.stock_movement_id
    JOIN public.reception_fournisseur_lignes l ON l.id=p.receipt_line_id JOIN public.reception_packaging k ON k.id=p.packaging_id
    WHERE p.stock_lot_id=$1::uuid AND m.status='POSTED' AND k.voided_at IS NULL`, [params.lotId])).rows[0] : null;
  const finishedReturn = !params.receiptLineId && !portion
    ? await readSubcontractFinishedLotEvidence(params.client, params.lotId) : null;
  const sourceDecision = portion ? await inspectOperationalLotQualityEligibility({
    ...params, lotId: portion.source_lot_id, receiptLineId: portion.receipt_line_id, qty: portion.admitted_quantity, unit: portion.unit,
  }) : finishedReturn ? await inspectOperationalLotQualityEligibility({
    ...params, lotId: finishedReturn.source_lot_id, receiptLineId: finishedReturn.receipt_line_id,
    qty: finishedReturn.quantity, unit: finishedReturn.unit,
  }) : null;
  const admission=!controls.rows.length?(await params.client.query<{id:string;quantity:number;unit:string;receipt_line_id:string;direct_consumed:number}>(`
    SELECT d.id::text,d.quantity::float8,d.unit,d.receipt_line_id::text,
      COALESCE((SELECT sum(abs(sl.qty)) FROM public.stock_movement_lines sl JOIN public.stock_movements sm ON sm.id=sl.movement_id
        WHERE sl.lot_id=d.lot_id AND sm.status='POSTED' AND sm.movement_type='OUT'
          AND sm.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
          AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=sm.id AND rev.status='POSTED')
          AND NOT EXISTS(SELECT 1 FROM public.of_material_consumptions mc WHERE mc.stock_movement_line_id=sl.id AND mc.reservation_id IS NOT NULL)),0)::float8 AS direct_consumed
    FROM public.consumable_receipt_admissions d JOIN public.reception_fournisseur_lignes rl ON rl.id=d.receipt_line_id
    WHERE d.lot_id=$1::uuid AND rl.lot_id=d.lot_id AND NOT rl.receipt_quality_required`,[params.lotId])).rows[0]:null;
  if(params.receiptLineId&&admission?.receipt_line_id!==params.receiptLineId&&(!controls.rows[0]||controls.rows[0].trigger_type!=="RECEPTION"||controls.rows[0].reception_ligne_id!==params.receiptLineId))
    throw new HttpError(409,"QUALITY_RECEIPT_CONTROL_REQUIRED","Ouvrez le contrôle qualité de cette réception et libérez la quantité acceptée avant la mise en stock.");
  const normalizedUnit = (value: string | null | undefined) => value?.trim().toUpperCase() || null;
  const articleUnit = normalizedUnit(lot.article_unit);
  const requestedUnit = normalizedUnit(params.unit);
  if(admission&&normalizedUnit(admission.unit)!==articleUnit)throw new HttpError(409,'QUALITY_ADMISSION_UNIT_MISMATCH','L’admission enregistrée utilise une unité différente de celle de l’article.');
  if (requestedUnit && articleUnit && requestedUnit !== articleUnit) {
    throw new HttpError(
      409,
      "QUALITY_UNIT_MISMATCH",
      "L'unité du mouvement ne correspond pas à l'unité de l'article du lot.",
      { lot_id: params.lotId, movement_unit: params.unit, article_unit: lot.article_unit }
    );
  }
  const conflictingControl = controls.rows.find((row) => {
    const controlUnit = normalizedUnit(row.unite);
    return Boolean(controlUnit && articleUnit && controlUnit !== articleUnit);
  });
  if (conflictingControl) {
    throw new HttpError(
      409,
      "QUALITY_CONTROL_UNIT_MISMATCH",
      "La décision Qualité du lot utilise une unité incompatible avec l'article.",
      { lot_id: params.lotId, article_unit: lot.article_unit, control_id: conflictingControl.id, control_unit: conflictingControl.unite }
    );
  }
  // A quality release is a finite entitlement.  `quality_control.qty_consumed`
  // is the formal ledger, but stock reservations are the operational
  // commitment made before the physical issue.  Count both ACTIVE and
  // CONSUMED reservations under the same control-row lock so two concurrent
  // reservations cannot both spend the same released quantity.
  const commitments = await params.client.query<{ qty: string }>(
    `
      SELECT (CASE
        -- A closed reservation cannot be edited. A posted return made
        -- AFTER exhaustion now has a replacement hold. Earlier corrections
        -- already reduced the then-active reservation and must not count twice.
        WHEN r.status='CONSUMED' AND r.of_id IS NOT NULL AND r.source_type IN ('OF_COMPONENT','OF')
          AND r.qty_consumed=r.qty_reserved THEN
          GREATEST(0,r.qty_reserved-COALESCE((
            SELECT SUM(original.qty)
            FROM public.of_material_consumptions original
            JOIN public.of_material_consumptions inverse
              ON inverse.id=original.compensated_by_id AND inverse.compensates_id=original.id
            JOIN public.stock_movements movement
              ON movement.id=inverse.stock_movement_id AND movement.reversal_of_id=original.stock_movement_id
            WHERE original.reservation_id=r.id AND original.of_id=r.of_id AND original.lot_id=r.lot_id
              AND original.article_id=r.article_id AND original.status='COMPENSATED'
              AND inverse.status='POSTED' AND inverse.qty=original.qty AND inverse.of_id=original.of_id
              AND inverse.article_id=original.article_id AND inverse.lot_id=original.lot_id
              AND inverse.unit_code=original.unit_code
              AND movement.status::text='POSTED' AND movement.movement_type::text='IN'
              AND movement.source_document_type='STOCK_COMPENSATION' AND movement.posted_at>r.consumed_at
          ),0))
        WHEN r.status='CONSUMED' OR(r.status='ACTIVE' AND(r.expires_at IS NULL OR r.expires_at>now())) THEN r.qty_reserved
        ELSE r.qty_consumed END)::text AS qty
      FROM public.stock_reservations r
      WHERE r.lot_id = $1::uuid
        AND(r.status IN ('ACTIVE', 'CONSUMED') OR r.qty_consumed>0)
      ${params.lockRows ? "FOR SHARE" : ""}
    `,
    [params.lotId]
  );
  // A released OLD material opening can have no Quality 360 control. Its
  // posted opening and current lot balances supply the quantity.
  // Any later control or receipt continues to use its own quality evidence.
  // A pre-reserved historical finished part may enter an assembly. Require
  // its posted opening, exact version, and reservation. This never grants a
  // new quantity or a direct issue against an uninspected finished lot.
  const alreadyReservedComponent = lot.historical_component && params.qty === 0;
  const historicalOpening = (lot.historical_material || alreadyReservedComponent) && lot.lot_status === "LIBERE" &&
    params.purpose === "RESERVE" && !params.receiptLineId && !portion && !finishedReturn &&
    !admission && !controls.rows.length
    ? (await params.client.query<{ movement_id: string; physical: number; reserved: number }>(`
        SELECT opening.id::text AS movement_id, stock.physical, stock.reserved
        FROM public.stock_movements opening
        JOIN public.stock_batches initial_batch ON initial_batch.id = opening.stock_batch_id
        CROSS JOIN LATERAL (
          SELECT COALESCE(sum(GREATEST(0, b.qty_total-b.qty_depreciated)),0)::float8 AS physical,
                 COALESCE(sum(b.qty_reserved),0)::float8 AS reserved
          FROM public.stock_batches b WHERE b.lot_id = $1::uuid
        ) stock
        WHERE initial_batch.lot_id = $1::uuid AND opening.movement_type='IN' AND opening.status='POSTED'
          AND opening.source_document_type='CERP_HISTORICAL_OPENING'
          AND opening.reason_code='HISTORICAL_OPENING' AND opening.qty>0
          AND EXISTS (SELECT 1 FROM public.stock_movement_lines line
            WHERE line.movement_id=opening.id AND line.lot_id=$1::uuid AND line.qty>0)
          AND NOT EXISTS (SELECT 1 FROM public.reception_fournisseur_lignes line WHERE line.lot_id=$1::uuid)
          AND NOT EXISTS (SELECT 1 FROM public.stock_movements inverse WHERE inverse.reversal_of_id=opening.id AND inverse.status='POSTED')
        ORDER BY opening.effective_at,opening.id LIMIT 1
      `, [params.lotId])).rows[0]
    : undefined;
  // Receipt entry measures admitted physical quantity. Reservations and issues
  // concern that same stock and must not be charged a second time here.
  const alreadyCommittedQty = params.receiptLineId ? 0
    : historicalOpening?.reserved ?? commitments.rows.reduce((sum, row) => sum + numeric(row.qty), 0);
  const nc = await params.client.query<{ total: number }>(
    `
      SELECT COUNT(*)::int AS total
      FROM public.non_conformity nc
      WHERE nc.lot_id = $1::uuid
        AND nc.status::text NOT IN ('CLOSED', 'CANCELLED')
        AND NOT EXISTS (
          SELECT 1 FROM public.non_conformity_dispositions d WHERE d.non_conformity_id = nc.id
        )
    `,
    [params.lotId]
  );
  const concessions = controlIds.length === 0
    ? { rows: [] as Array<{ decision_id: string; derogation_id: string | null }> }
    : await params.client.query<{ decision_id: string; derogation_id: string | null }>(
      `
        SELECT rd.id::text AS decision_id, rd.derogation_id::text AS derogation_id
        FROM public.quality_release_decision rd
        LEFT JOIN public.quality_derogation d ON d.id = rd.derogation_id
        WHERE rd.quality_control_id = ANY($1::uuid[])
        ORDER BY rd.decided_at DESC, rd.id DESC
      `,
      [controlIds]
    );
  const activeConcession = concessions.rows.find(row => row.derogation_id !== null) ?? null;
  const derogation = activeConcession
    ? await params.client.query<{ status: string; valid_to: string | null }>(
      `SELECT status, valid_to::text AS valid_to FROM public.quality_derogation WHERE id = $1::uuid`,
      [activeConcession.derogation_id]
    )
    : { rows: [] as Array<{ status: string; valid_to: string | null }> };

  const target: EligibilityTarget = {
    object_type: "LOT",
    object_id: params.lotId,
    label: lot.lot_code,
    qty_requested: params.qty,
    lot_status: lot.lot_status,
    expiry_at: lot.expiry_at,
    qty_released: portion || finishedReturn
      ? (() => {
          const admitted = portion?.stock_quantity ?? finishedReturn!.quantity;
          return Math.min(sourceDecision?.eligibility.allowed ? admitted : 0,
            controls.rows.length ? numeric(controls.rows[0].qty_released) : admitted);
        })()
      : admission?.quantity ?? historicalOpening?.physical ?? controls.rows.reduce((sum, row) => sum + numeric(row.qty_released), 0),
    qty_held: controls.rows.reduce((sum, row) => sum + numeric(row.qty_held), 0),
    qty_consumed: params.receiptLineId ? 0
      : portion?.direct_consumed ?? finishedReturn?.direct_consumed ?? admission?.direct_consumed
      ?? controls.rows.reduce((sum, row) => sum + numeric(row.qty_consumed), 0),
    open_nc_without_disposition: Number(nc.rows[0]?.total ?? 0),
    pending_mandatory_controls: controls.rows.filter((row) => row.pending).length,
    derogation: derogation.rows[0] ?? null,
  };
  if (lot.customer_return_quantity != null) {
    target.qty_released = Math.min(target.qty_released, numeric(returned?.released), numeric(lot.customer_return_quantity));
    target.qty_consumed = Math.max(target.qty_consumed, numeric(returned?.spent));
  }
  const at = new Date();
  // Call the evaluator explicitly before asserting to preserve a single,
  // inspectable decision snapshot for the enclosing audit record.
  // Evaluate the requested write together with prior stock commitments.  The
  // returned target remains truthful about this command's own requested
  // quantity; the commitment is carried separately in the audit payload.
  const evaluationTarget = {
    ...target,
    qty_requested: target.qty_requested + alreadyCommittedQty,
  };
  const eligibility=evaluateQualityEligibility(evaluationTarget,params.purpose,at);
  if (eligibility.allowed && lot.customer_return_quantity != null && params.qty > 0 && params.stockBatchId !== undefined) {
    await assertCustomerReturnPosition(params.client, {
      lotId: params.lotId, qty: params.qty, operation: "WITHDRAW", stockBatchId: params.stockBatchId,
    }, { target, already_committed_qty: alreadyCommittedQty });
  }
  return {
    eligibility,
    evaluationTarget,
    available:Math.max(0,eligibility.qty_allowed-alreadyCommittedQty),
    purpose: params.purpose,
    target,
    already_committed_qty: alreadyCommittedQty,
    evaluated_at: at.toISOString(),
    evidence: {
      control_ids: [...new Set([...controlIds, ...(sourceDecision?.evidence.control_ids ?? [])])],
      release_decision_ids: [...new Set([...concessions.rows.map((row) => row.decision_id), ...(sourceDecision?.evidence.release_decision_ids ?? [])])],
      derogation_ids: [...new Set([...concessions.rows.map((row) => row.derogation_id).filter((id): id is string => id !== null), ...(sourceDecision?.evidence.derogation_ids ?? [])])],
      receipt_admission_ids:admission?[admission.id]:[],
      receipt_portion_ids:portion?[portion.id]:[],
      ...(historicalOpening ? { historical_opening_movement_id: historicalOpening.movement_id } : {}),
      ...(finishedReturn ? { subcontract_return_line_ids: [finishedReturn.receipt_line_id] } : {}),
    },
  };
}

/**
 * Packaging changes neither stock nor reservations. The same finished pieces
 * can be packed AND set aside for delivery. Lock eligibility first, as for a
 * shipment, then check the packed balance after the caller locks the batches.
 * Never give credit for consumed, expired or released reservations.
 */
export async function lockFinishedPackagingQuality(client: Queryable, lotId: string) {
  const decision = await assertOperationalLotQualityEligibility({ client, lotId, qty: 0, purpose: "RESERVE" });
  const committed = decision.already_committed_qty;
  // The above gate already holds the lot and reservation rows in this transaction.
  const active = committed > 0 ? (await client.query<{ active_unconsumed: string }>(`
    SELECT COALESCE(sum(GREATEST(0, r.qty_reserved - r.qty_consumed)), 0)::text AS active_unconsumed
      FROM public.stock_reservations r
     WHERE r.lot_id = $1::uuid AND r.status = 'ACTIVE'
       AND (r.expires_at IS NULL OR r.expires_at > now())
  `, [lotId])).rows[0] : undefined;
  const overlap = Math.min(committed, numeric(active?.active_unconsumed));
  return (packedInStock: number) => {
    if (!Number.isFinite(packedInStock) || packedInStock <= 0) {
      throw new HttpError(409, "PACKAGING_QUANTITY_CHANGED", "La quantité à conditionner a changé. Actualisez le lot.");
    }
    assertQualityEligibility({
      ...decision.target,
      qty_requested: committed + Math.max(0, packedInStock - overlap),
    }, decision.purpose, new Date(decision.evaluated_at));
  };
}

export async function readOperationalLotQualityEligibility(params:{client:Queryable;lotId:string;qty:number;stockBatchId?:string|null;unit?:string|null;purpose:QualityEligibilityPurpose}){
  return inspectOperationalLotQualityEligibility({...params,lockRows:false});
}
export async function assertOperationalLotQualityEligibility(params:{client:Queryable;lotId:string;qty:number;stockBatchId?:string|null;unit?:string|null;purpose:QualityEligibilityPurpose}):Promise<OperationalQualityDecision>{
  const decision=await inspectOperationalLotQualityEligibility({...params,lockRows:true});
  assertQualityEligibility(decision.evaluationTarget,params.purpose,new Date(decision.evaluated_at));
  return {purpose:decision.purpose,target:decision.target,already_committed_qty:decision.already_committed_qty,evaluated_at:decision.evaluated_at,evidence:decision.evidence};
}

/** qty includes this entry and all previous posted entries for the receipt line. */
export async function assertReceiptLotQualityEligibility(params:{client:Queryable;lotId:string;receiptLineId:string;qty:number;unit:string}){
  const decision=await inspectOperationalLotQualityEligibility({...params,purpose:"RESERVE",lockRows:true});
  assertQualityEligibility(decision.evaluationTarget,"RESERVE",new Date(decision.evaluated_at));
  return decision;
}
export async function readReceiptLotQualityEligibility(params:{client:Queryable;lotId:string;receiptLineId:string;qty:number;unit:string}){
  return inspectOperationalLotQualityEligibility({...params,purpose:"RESERVE",lockRows:false});
}

/**
 * Records an unreserved physical OUT against the exact quality-control row
 * whose entitlement was locked and evaluated.  Reserved flows deliberately
 * do not call this: their ACTIVE/CONSUMED reservation remains the durable
 * commitment ledger and charging both ledgers would double-count it.
 */
export async function recordDirectLotQualityConsumption(params: {
  client: Queryable;
  decision: OperationalQualityDecision;
  qty: number;
}): Promise<void> {
  if (!Number.isFinite(params.qty) || params.qty <= 0) {
    throw new HttpError(422, "QUALITY_MOVEMENT_QTY_INVALID", "Quantité de sortie invalide pour le contrôle Qualité.");
  }
  const controlId = params.decision.evidence.control_ids[0] ?? null;
  // A portion's posted OUT ledger is authoritative, just as for direct
  // admissions. Incrementing the parent QC would charge the receipt twice.
  if (params.decision.evidence.receipt_portion_ids?.length || params.decision.evidence.subcontract_return_line_ids?.length) return;
  if (!controlId) {
    // The gate already bounded direct OUTs under the lot lock for these sources.
    // The posted physical movement tracks their consumption.
    if (params.decision.evidence.receipt_admission_ids?.length || params.decision.evidence.historical_opening_movement_id) return;
    // The assertion cannot normally succeed without a current control, but do
    // not silently turn an unexpected data shape into an unbounded release.
    throw new HttpError(409, "QUALITY_CONTROL_MISSING", "Aucun contrôle Qualité ne peut enregistrer cette consommation.");
  }
  const updated = await params.client.query<{ id: string }>(
    `
      UPDATE public.quality_control
      SET qty_consumed = qty_consumed + $2,
          updated_at = now()
      WHERE id = $1::uuid
      RETURNING id::text AS id
    `,
    [controlId, params.qty]
  );
  if (!updated.rows[0]) {
    throw new HttpError(409, "QUALITY_CONTROL_MISSING", "Le contrôle Qualité de la sortie est introuvable.");
  }
}
