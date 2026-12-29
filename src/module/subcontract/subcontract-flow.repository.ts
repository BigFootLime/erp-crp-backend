import { customerReleaseSql, postedMovementSql } from "../receptions/repository/supplier-nc-evidence.sql";
import { inspectedGoodQuantity } from "../receptions/domain/treatment-distribution";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import { assertOperationalLotQualityEligibility, assertReceiptLotQualityEligibility,
  readOperationalLotQualityEligibility, readReceiptLotQualityEligibility } from "../qualite/repository/quality-operational-gate.repository";
import { readSubcontractReturnSources } from "./subcontract-return-proof.repository";
import { SUBCONTRACT_CUSTOMER_RELEASE, SUBCONTRACT_FINISHED_STOCK } from "../receptions/repository/receipt-subcontract-stock-evidence";
import type {
  SubcontractFlow,
  SubcontractReturn,
} from "./subcontract-flow.types";
type Db = Pick<PoolClient, "query">;
type ReturnRow = {
  id: string;
  package_id: string;
  of_operation_id: string;
  receipt_line_id: string | null;
  receipt_number: string | null;
  lot_id: string;
  lot_code: string;
  qty: number;
  unit: string;
  returned_at: string;
  transferred: number;
  stocked_as_output: number;
};

export async function subcontractFlowInstalled(tx: Db) {
  return (
    (
      await tx.query(`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='production_transfer_batches' AND column_name='subcontract_origin_id') AS installed`)
    ).rows[0]?.installed === true
  );
}

/** Returns remain WIP. Receipt and Quality own their physical and released quantities. */
export async function readSubcontractFlows(
  tx: Db,
  operationIds: string[],
): Promise<SubcontractFlow[]> {
  if (!operationIds.length || !(await subcontractFlowInstalled(tx))) return [];
  const packages = (
    await tx.query(
      `SELECT p.*,o.of_id,cf.fournisseur_id,COALESCE(f.nom,f.raison_sociale) AS supplier_name,cf.id AS order_id,cf.code AS order_code,
    COALESCE(l.date_promesse,cf.date_promesse)::text AS promised_date,
    l.delai_jours AS lead_days,
    (SELECT origin.preparation_snapshot->>'leadBasis' FROM public.subcontract_purchase_origins origin
      WHERE origin.line_id=p.supplier_order_line_id) AS lead_basis,
    CASE WHEN l.date_promesse IS NOT NULL THEN 'LINE' WHEN cf.date_promesse IS NOT NULL THEN 'ORDER' ELSE 'ESTIMATE' END AS promise_source,
    COALESCE((SELECT loss.qty FROM public.subcontract_shortfalls loss WHERE loss.package_id=p.id),0)::int AS lost,
            COALESCE(sum(e.qty) FILTER(WHERE e.event_type='ISSUE'),0)::float8 AS issued,
    COALESCE(sum(e.qty) FILTER(WHERE e.event_type='RETURN'),0)::float8 AS returned,
    min(e.created_at) FILTER(WHERE e.event_type='ISSUE') AS departed_at,
    max(e.created_at) FILTER(WHERE e.event_type='ISSUE') AS last_departed_at,
    (SELECT max(r.reception_date) FROM public.reception_subcontract_origins b
      JOIN public.reception_fournisseur_lignes rl ON rl.id=b.receipt_line_id
      JOIN public.receptions_fournisseurs r ON r.id=rl.reception_id WHERE b.package_id=p.id) AS last_return_at
    FROM public.subcontract_work_packages p JOIN public.of_operations o ON o.id=p.of_operation_id
    JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id
    JOIN public.commande_fournisseur cf ON cf.id=l.commande_id JOIN public.fournisseurs f ON f.id=cf.fournisseur_id
    LEFT JOIN public.subcontract_work_package_ledger e ON e.package_id=p.id
    WHERE p.of_operation_id=ANY($1::uuid[]) AND p.status<>'CANCELLED'
    GROUP BY p.id,o.of_id,cf.id,f.nom,f.raison_sociale,l.date_promesse,l.delai_jours ORDER BY p.created_at,p.id`,
      [operationIds],
    )
  ).rows;
  // Include every return sharing these lots: a release entitlement cannot be reused by another package/OF.
  const rows = (
    await tx.query<ReturnRow>(
      `SELECT origin.id::text,origin.package_id::text,p.of_operation_id::text,origin.receipt_line_id::text,
    r.reception_no AS receipt_number,rl.lot_id::text,lot.lot_code,origin.quantity::float8 AS qty,rl.unite AS unit,
    r.reception_date::timestamptz::text AS returned_at,
    COALESCE((SELECT sum(b.released_quantity) FROM public.production_transfer_batches b WHERE b.subcontract_origin_id=origin.id),0)::float8 AS transferred,
    COALESCE((SELECT sum(COALESCE((e.details->'originQuantities'->>origin.id::text)::numeric,origin.quantity)) FROM public.reception_processing_events e
        JOIN public.of_receipts receipt ON receipt.id=(e.details->>'productionReceiptId')::uuid
        JOIN public.stock_movements m ON m.id=receipt.stock_movement_id AND m.status='POSTED'
        WHERE e.receipt_line_id=rl.id AND e.event_type=$2 AND (e.details->'originIds') ? origin.id::text),0)::float8 AS stocked_as_output
    FROM public.reception_subcontract_origins origin JOIN public.subcontract_work_packages p ON p.id=origin.package_id
    JOIN public.reception_fournisseur_lignes rl ON rl.id=origin.receipt_line_id
    JOIN public.lots lot ON lot.id=rl.lot_id JOIN public.receptions_fournisseurs r ON r.id=rl.reception_id
    WHERE origin.receipt_line_id IN(SELECT x.receipt_line_id FROM public.reception_subcontract_origins x
      JOIN public.subcontract_work_packages xp ON xp.id=x.package_id WHERE xp.of_operation_id=ANY($1::uuid[]))
    ORDER BY origin.created_at,origin.id`,
      [operationIds, SUBCONTRACT_FINISHED_STOCK],
    )
  ).rows;
  const budget = new Map<string, number>(),
    reasons = new Map<string, string[]>();
  const uncheckedOrigins = new Set<string>();
  const nonconformingOrigins = new Set<string>();
  const fullyIsolated = new Set<string>();
  const conceded = new Map<string, number>();
  const sortedGood = new Map<string, number>();
  const departures = new Map<string, Pick<SubcontractReturn, "issueSequence" | "issueQuantity" | "issueLot">>();
  for (const row of rows) {
    if (!row.receipt_line_id || budget.has(row.receipt_line_id)) continue;
    for (const source of await readSubcontractReturnSources(tx, row.receipt_line_id)) {
      if (source.issueSequence) {
        departures.set(source.originId, { issueSequence: source.issueSequence,
          issueQuantity: source.issueQuantity, issueLot: source.lotCode });
      }
      if (!source.recorded || source.proofStatus === "MISSING" || source.proofStatus === "UNDETERMINED") uncheckedOrigins.add(source.originId);
      if (source.recorded?.verdict === "NON_CONFORME") {
        nonconformingOrigins.add(source.originId);
        if (source.recorded.disposition && source.recorded.quantityGood === 0 &&
            source.recorded.quantityIsolated === source.quantity) fullyIsolated.add(source.originId);
        sortedGood.set(source.originId, inspectedGoodQuantity(source));
        const approvals = await approvedCustomerSubcontractOrigins(tx, row.receipt_line_id, source.originId);
        let accepted = 0;
        for (const approval of approvals) {
          const gate = await readOperationalLotQualityEligibility({client:tx,lotId:approval.lotId,qty:0,unit:approval.unit,purpose:"RESERVE"});
          if (gate.eligibility.allowed) accepted += Math.min(gate.target.qty_released, approval.quantity);
        }
        conceded.set(source.originId, accepted);
      }
    }
    try {
      const q = await readReceiptLotQualityEligibility({
        client: tx,
        lotId: row.lot_id,
        receiptLineId: row.receipt_line_id,
        qty: 0,
        unit: row.unit,
      });
      const stocked = Number(
        (
          await tx.query(
            `SELECT COALESCE(sum(s.qty),0)::float8 AS qty FROM public.reception_fournisseur_stock_receipts s
        JOIN public.stock_movements m ON m.id=s.stock_movement_id WHERE s.reception_line_id=$1::uuid AND m.status='POSTED'`,
            [row.receipt_line_id],
          )
        ).rows[0].qty,
      );
      budget.set(
        row.receipt_line_id,
        q.eligibility.blocks.length
          ? 0
          : Math.max(0, q.target.qty_released - stocked),
      );
      reasons.set(
        row.receipt_line_id,
        q.eligibility.blocks.map((b) => b.message),
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      budget.set(row.receipt_line_id, 0);
      reasons.set(row.receipt_line_id, [e.message]);
    }
  }
  const returns: SubcontractReturn[] = rows.map((row) => {
    const unchecked = uncheckedOrigins.has(row.id);
    const nonconforming = nonconformingOrigins.has(row.id);
    const available = row.receipt_line_id ? budget.get(row.receipt_line_id) ?? 0 : 0;
    const good = unchecked ? 0 : Math.min(nonconforming ? sortedGood.get(row.id) ?? 0 : row.qty, available);
    const released = unchecked ? 0 : Math.min(row.qty, good + (conceded.get(row.id) ?? 0));
    if (row.receipt_line_id) budget.set(row.receipt_line_id, Math.max(0, available - good));
    return {
      id: row.id,
      ...departures.get(row.id),
      ...(nonconforming ? { nonconformingInspection: true as const } : {}),
      ...(released > good ? { customerAccepted: released - good } : {}),
      ...(nonconforming && !unchecked ? { isolated: Math.max(0, row.qty - (sortedGood.get(row.id) ?? 0) - (conceded.get(row.id) ?? 0)) } : {}),
      packageId: row.package_id,
      operationId: row.of_operation_id,
      receiptLineId: row.receipt_line_id,
      receiptNumber: row.receipt_number,
      lotId: row.lot_id,
      lotCode: row.lot_code,
      quantity: Number(row.qty),
      returnedAt: new Date(row.returned_at).toISOString(),
      released,
      transferred: Number(row.transferred),
      ...(row.stocked_as_output > 0 ? { stockedAsOutput: row.stocked_as_output } : {}),
      transferable: Math.max(0, released - row.transferred - row.stocked_as_output),
      blockers: !row.receipt_line_id
        ? [
            "Rattacher ce retour historique à sa réception avant tout transfert.",
          ]
        : [
            ...(!nonconforming || sortedGood.get(row.id) ? reasons.get(row.receipt_line_id) ?? [] : []),
            ...(unchecked ? ["Vérifiez l’aspect du retour de traitement avant de continuer."] : []),
            ...(nonconforming && released <= 0 && !fullyIsolated.has(row.id) ? ["Le retour non conforme reste soumis à sa disposition Qualité."] : []),
            ...(row.transferred > released
              ? [
                  "La qualité ne couvre plus les quantités transférées : vérifier les opérations suivantes.",
                ]
              : []),
          ],
    };
  });
  return packages.map((p) => {
    const own = returns.filter((r) => r.packageId === p.id);
    const flow = {
      packageId: p.id,
      operationId: p.of_operation_id,
      ofId: Number(p.of_id),
      supplierId: p.fournisseur_id,
      supplierName: p.supplier_name,
      orderId: p.order_id,
      orderCode: p.order_code,
      orderLineId: p.supplier_order_line_id,
      unit: p.unit,
      planned: Number(p.qty_planned),
      issued: Number(p.issued),
      returned: Number(p.returned),
      ...(p.lost ? { lost: Number(p.lost) } : {}),
      custody: Number(p.issued) - Number(p.returned) - Number(p.lost ?? 0),
      released: own.reduce((n, r) => n + r.released, 0),
      transferred: own.reduce((n, r) => n + r.transferred, 0),
      promisedDate: p.promised_date,
      leadDays: p.lead_days ?? null,
      leadBasis: p.lead_basis === "CALENDAR" ? "CALENDAR" as const : "WORKING" as const,
      promiseSource: p.promise_source,
      departedAt: p.departed_at ? new Date(p.departed_at).toISOString() : null,
      lastDepartedAt: p.last_departed_at ? new Date(p.last_departed_at).toISOString() : null,
      lastReturnAt: p.last_return_at
        ? new Date(p.last_return_at).toISOString()
        : null,
      status: p.status,
      returns: own,
    };
    return {
      ...flow,
      version: createHash("sha256").update(JSON.stringify(flow)).digest("hex"),
    };
  });
}

async function approvedCustomerSubcontractOrigins(tx: Db, lineId: string, originId: string) {
  return (await tx.query<{lotId: string; quantity: number; unit: string}>(`SELECT
    e.details->>'stockLotId' AS "lotId",(e.details->>'quantity')::float8 AS quantity,e.details->>'unit' AS unit
    FROM public.reception_processing_events e JOIN public.stock_movements m
      ON m.id=(e.details->>'quarantineOutboundMovementId')::uuid AND ${postedMovementSql("m")}
    WHERE e.receipt_line_id=$1::uuid AND e.event_type=$2 AND e.details->>'originId'=$3
      AND ${customerReleaseSql("e","m",true)}
    ORDER BY e.details->>'stockLotId'`, [lineId,SUBCONTRACT_CUSTOMER_RELEASE,originId])).rows;
}

export async function assertSubcontractOriginQuality(tx: Db, origin: {originId: string; receiptLineId: string; lotId: string; quantity: number; unit: string}) {
  const approvals = await approvedCustomerSubcontractOrigins(tx, origin.receiptLineId, origin.originId);
  if (!approvals.length) {
    await assertReceiptLotQualityEligibility({client:tx,lotId:origin.lotId,receiptLineId:origin.receiptLineId,qty:origin.quantity,unit:origin.unit});
    return;
  }
  let allowed = 0;
  const source = (await readSubcontractReturnSources(tx, origin.receiptLineId)).find(item => item.originId === origin.originId);
  if (source && inspectedGoodQuantity(source) > 0) {
    const gate = await assertReceiptLotQualityEligibility({client:tx,lotId:origin.lotId,receiptLineId:origin.receiptLineId,qty:0,unit:origin.unit});
    allowed = Math.min(gate.target.qty_released, inspectedGoodQuantity(source));
  }
  for (const lot of approvals) {
    try {
      const gate = await assertOperationalLotQualityEligibility({client:tx,lotId:lot.lotId,qty:0,unit:lot.unit,purpose:"RESERVE"});
      allowed += Math.min(lot.quantity, gate.target.qty_released);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "QUALITY_NOT_ELIGIBLE") throw error;
    }
  }
  if (allowed + 1e-9 < origin.quantity)
    throw new HttpError(409,"SUBCONTRACT_CONCESSION_QUANTITY_NOT_RELEASED","La dérogation ne couvre pas toute la quantité demandée.");
}

/** Effective release for one edge, capped again after any newer Quality decision. */
export async function readExternalTransfers(tx: Db, flows: SubcontractFlow[]) {
  const returns = flows.flatMap((p) => p.returns),
    byReturn = new Map(returns.map((r) => [r.id, r.released]));
  if (!returns.length) return [];
  const rows = (
    await tx.query<{
      id: string;
      operation_id: string;
      successor_operation_id: string;
      subcontract_origin_id: string;
      released_quantity: number;
      created_at: string;
    }>(
      `
    SELECT id::text,operation_id::text,successor_operation_id::text,subcontract_origin_id::text,released_quantity::float8,created_at::text
    FROM public.production_transfer_batches WHERE subcontract_origin_id=ANY($1::uuid[]) ORDER BY created_at,id`,
      [returns.map((r) => r.id)],
    )
  ).rows;
  return rows.map((row) => {
    const effective = Math.min(
      row.released_quantity,
      byReturn.get(row.subcontract_origin_id) ?? 0,
    );
    byReturn.set(
      row.subcontract_origin_id,
      Math.max(0, (byReturn.get(row.subcontract_origin_id) ?? 0) - effective),
    );
    return { ...row, effective };
  });
}
