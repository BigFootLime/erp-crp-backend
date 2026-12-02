import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { createRecursiveOrdresFabrication } from "../domain/of-generation";
import { materialPropertiesFingerprint } from "../domain/of-material";
import type { ProductionLossCommand } from "../validators/production-loss.validators";
import { preparationAudit } from "./production-preparation.repository";
import type { AuditContext } from "./production.repository";

type Db = Pick<PoolClient, "query">;
type Demand = {
  allocationId: number;
  demandOfId: number;
  lineId: number;
  affaireId: number;
  reference: string;
  dueDate: string | null;
  quantity: number;
  articleId: string;
  pieceId: string;
  versionId: string;
  clientId: string;
  commandId: number;
};
type Candidate = { id: number; number: string; remaining: number; clientId: string | null };
type Assignment = {
  id: string; allocationId: number; reference: string; ofId: number; number: string;
  mode: "DRAFT" | "TRANSFER"; quantity: number; credited: number; status: string;
};
type ShortfallState = {
  demands: Array<Demand & { candidates: Candidate[] }>;
  assignments: Assignment[];
  settlementPending: boolean;
};

export async function shortfallSchemaAvailable(tx: Db) {
  return (await tx.query<{ installed: boolean }>(
    "SELECT to_regclass('public.production_shortfall_assignments') IS NOT NULL AS installed",
  )).rows[0]?.installed === true;
}

export async function lockShortfallTarget(tx: Db, targetId: number) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["production-shortfall-target:" + targetId]);
}

// A held receipt is still part of the finished OF's output. Let Quality settle it
// before promising those pieces a second time to an affair.
const remainingOutputSql = `
  SELECT f.id,
    greatest(f.quantite_bonne-COALESCE((SELECT sum(
      CASE WHEN lot.lot_status='BLOQUE' THEN r.qty_ok
      WHEN NOT EXISTS (SELECT 1 FROM public.production_receipt_lane_intents i WHERE i.receipt_id=r.id)
        AND lot.lot_status='LIBERE' THEN r.qty_ok
      ELSE LEAST(r.qty_ok, COALESCE((SELECT sum(a.quantity) FROM public.production_receipt_lane_assignments a WHERE a.receipt_id=r.id),0)) END)
      FROM public.of_receipts r JOIN public.lots lot ON lot.id=r.lot_id
      JOIN public.stock_movements m ON m.id=r.stock_movement_id AND m.status='POSTED'
      WHERE r.of_id=f.id),0),0) AS quantity
  FROM public.ordres_fabrication f WHERE f.id=$1
`;

export async function readShortfallState(tx: Db, ofId: number, finished: boolean): Promise<ShortfallState> {
  const empty = { demands: [], assignments: [], settlementPending: false };
  if (!await shortfallSchemaAvailable(tx)) return empty;
  const assignments = (await tx.query<Assignment>(`
    SELECT a.id::text,a.allocation_id::int AS "allocationId",f.reference,
      target.id::int AS "ofId",target.numero AS number,a.mode,a.quantity,target.statut::text AS status,
      COALESCE((SELECT sum(c.quantity) FROM public.production_shortfall_receipt_credits c WHERE c.assignment_id=a.id),0)::float8 AS credited
    FROM public.production_shortfall_assignments a
    JOIN public.ordres_fabrication target ON target.id=a.target_of_id
    JOIN public.commande_ligne_affaire_allocation d ON d.id=a.allocation_id
    JOIN public.affaire f ON f.id=d.livraison_affaire_id
    WHERE a.finished_of_id=$1 ORDER BY a.created_at,a.id`, [ofId])).rows;
  if (!finished) return { ...empty, assignments };

  const unsettled = (await tx.query<{ pending: boolean }>(
    `SELECT quantity>0 AS pending FROM (${remainingOutputSql}) available`, [ofId],
  )).rows[0]?.pending === true;
  if (unsettled) return { ...empty, assignments, settlementPending: true };

  const rows = (await tx.query<Demand>(`
    WITH grouping AS (
      SELECT id,quantity_semantics,producer_own_quantity FROM public.production_consolidations
      WHERE producer_of_id=$1 AND state='ACTIVE'
    ), sources AS (
      SELECT source_of_id AS id,greatest(a.quantity-a.received_quantity,0) AS share
      FROM grouping g JOIN public.production_consolidation_allocations a
        ON a.consolidation_id=g.id AND a.state='ACTIVE'
      UNION ALL
      SELECT $1::bigint,g.producer_own_quantity FROM (SELECT 1) base LEFT JOIN grouping g ON true
      WHERE g.id IS NULL OR g.quantity_semantics='EXISTING_SURPLUS_V1'
    ), physical_demands AS (
      SELECT DISTINCT ON (d.id)
        d.id,d.commande_ligne_id AS line_id,d.livraison_affaire_id AS affaire_id,o.id AS demand_of_id,
        o.article_id,o.piece_technique_id,o.piece_technique_version_id,c.client_id,c.id AS command_id,
        f.reference,COALESCE(promised.date,l.delai_client) AS due_date,
        CASE WHEN bool_or(s.share IS NULL) OVER (PARTITION BY d.id) THEN NULL
          ELSE sum(s.share) OVER (PARTITION BY d.id)-COALESCE((SELECT sum(k.quantity)
            FROM public.production_shortfall_assignments a
            JOIN public.production_shortfall_receipt_credits k ON k.assignment_id=a.id
            WHERE a.finished_of_id=$1 AND a.allocation_id=d.id),0) END AS share,
        COALESCE(assigned.quantity,0) AS pending,
        greatest(0,d.qty_ordered - d.qty_delivered
          - COALESCE(reserved.quantity,0) - COALESCE(prepared.quantity,0) - COALESCE(other.quantity,0)) AS missing
      FROM sources s JOIN public.ordres_fabrication o ON o.id=s.id AND o.parent_of_id IS NULL
      JOIN public.commande_ligne l ON l.id=o.commande_ligne_id AND l.article_id=o.article_id
      JOIN public.commande_client c ON c.id=o.commande_id AND c.id=l.commande_id AND c.order_type<>'INTERNE'
      JOIN public.commande_ligne_affaire_allocation d ON d.commande_ligne_id=l.id
        AND o.affaire_id IN (d.livraison_affaire_id,d.production_affaire_id)
      JOIN public.affaire f ON f.id=d.livraison_affaire_id AND f.statut::text NOT IN ('ANNULE','ANNULEE','CANCELLED')
      LEFT JOIN LATERAL (
        SELECT sum(r.qty_reserved-r.qty_consumed) AS quantity FROM public.stock_reservations r
        WHERE r.commande_ligne_affaire_allocation_id=d.id AND r.status='ACTIVE'
      ) reserved ON true
      LEFT JOIN LATERAL (
        SELECT sum(a.quantite-a.qty_consumed) AS quantity FROM public.bon_livraison_ligne_allocations a
        JOIN public.bon_livraison_ligne line ON line.id=a.bon_livraison_ligne_id
        JOIN public.bon_livraison bl ON bl.id=line.bon_livraison_id
        WHERE a.commande_ligne_affaire_allocation_id=d.id AND a.reservation_id IS NULL
          AND bl.statut NOT IN ('CANCELLED','SHIPPED','DELIVERED')
      ) prepared ON true
      LEFT JOIN LATERAL (
        SELECT min(p.due_date) AS date FROM public.delivery_promise_roots r
        JOIN public.delivery_promise_parts p ON p.root_id=r.id AND p.retired_at IS NULL
        WHERE r.allocation_id=d.id AND p.quantity>COALESCE((SELECT sum(x.quantity)
          FROM public.delivery_promise_shipments x WHERE x.part_id=p.id),0)
      ) promised ON true
      LEFT JOIN LATERAL (
        SELECT sum(greatest(0,of2.quantite_lancee-of2.quantite_rebut-COALESCE(
          (SELECT sum(out.qty_ok) FROM public.of_output_lots out WHERE out.of_id=of2.id),0))) AS quantity
        FROM public.ordres_fabrication of2
        WHERE of2.commande_ligne_id=l.id AND of2.id<>$1 AND of2.id NOT IN (SELECT id FROM sources)
          AND of2.affaire_id IN (d.livraison_affaire_id,d.production_affaire_id)
          AND of2.parent_of_id IS NULL AND of2.statut IN ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE')
          AND of2.piece_technique_id=o.piece_technique_id AND of2.article_id=o.article_id
          AND COALESCE(of2.piece_technique_version_id::text,of2.technical_preparation->>'selected_version_id')=o.piece_technique_version_id::text
          AND NOT EXISTS (SELECT 1 FROM public.production_shortfall_assignments a WHERE a.target_of_id=of2.id)
          AND NOT EXISTS (SELECT 1 FROM public.production_consolidation_allocations a
            JOIN public.production_consolidations g ON g.id=a.consolidation_id AND g.state='ACTIVE'
            WHERE a.source_of_id=of2.id AND a.state='ACTIVE')
      ) other ON true
      LEFT JOIN LATERAL (
        SELECT sum(greatest(0,a.quantity-COALESCE((SELECT sum(cr.quantity)
          FROM public.production_shortfall_receipt_credits cr WHERE cr.assignment_id=a.id),0))) AS quantity
        FROM public.production_shortfall_assignments a JOIN public.ordres_fabrication t ON t.id=a.target_of_id
        WHERE a.allocation_id=d.id AND (t.statut IN ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE')
          OR (t.statut='TERMINE' AND t.quantite_bonne > COALESCE((
            SELECT sum(ra.quantity) FROM public.of_receipts r
            JOIN public.lots lot ON lot.id=r.lot_id
            LEFT JOIN LATERAL (SELECT CASE WHEN lot.lot_status='BLOQUE' THEN r.qty_ok
              ELSE COALESCE(sum(la.quantity),0) END AS quantity FROM public.production_receipt_lane_assignments la WHERE la.receipt_id=r.id) ra ON true
            WHERE r.of_id=t.id),0)))
      ) assigned ON true
      WHERE o.piece_technique_version_id IS NOT NULL AND COALESCE(d.article_ref_id,l.article_id)=o.article_id
      ORDER BY d.id,o.id
    )
    SELECT id::int AS "allocationId",demand_of_id::int AS "demandOfId",line_id::int AS "lineId",
      affaire_id::int AS "affaireId",reference,due_date::text AS "dueDate",
      floor(least(missing,COALESCE(share,missing))-pending)::int AS quantity,article_id::text AS "articleId",
      piece_technique_id::text AS "pieceId",piece_technique_version_id::text AS "versionId",
      client_id AS "clientId",command_id::int AS "commandId"
    FROM physical_demands WHERE floor(least(missing,COALESCE(share,missing))-pending)>0
    ORDER BY due_date NULLS LAST,id`, [ofId])).rows;

  const demands = [];
  for (const demand of rows) {
    const candidates = (await tx.query<Candidate>(`
      SELECT t.id::int,t.numero AS number,available.quantity::float8 AS remaining,t.client_id AS "clientId"
      FROM public.ordres_fabrication t
      LEFT JOIN public.commande_client c ON c.id=t.commande_id
      CROSS JOIN LATERAL (SELECT t.quantite_lancee-t.quantite_rebut
        -COALESCE((SELECT sum(o.qty_ok) FROM public.of_output_lots o WHERE o.of_id=t.id),0)
        -COALESCE((SELECT sum(greatest(0,a.quantity-COALESCE((SELECT sum(k.quantity)
          FROM public.production_shortfall_receipt_credits k WHERE k.assignment_id=a.id),0)))
          FROM public.production_shortfall_assignments a WHERE a.target_of_id=t.id),0) AS quantity) available
      WHERE t.id<>$1 AND t.id<>$2 AND t.article_id=$3::uuid AND t.piece_technique_id=$4::uuid AND t.piece_technique_version_id=$5::uuid
        AND t.statut IN ('EN_COURS','EN_PAUSE') AND t.parent_of_id IS NULL AND t.commande_ligne_id IS NULL
        AND (t.commande_id IS NULL OR (c.order_type='INTERNE' AND c.internal_order_purpose='STOCK'))
        AND (t.client_id IS NULL OR t.client_id=$6)
        AND available.quantity>=1
        AND NOT EXISTS (SELECT 1 FROM public.production_consolidations g WHERE g.producer_of_id=t.id AND g.state='ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM public.production_consolidation_allocations a JOIN public.production_consolidations g
          ON g.id=a.consolidation_id AND g.state='ACTIVE' WHERE a.source_of_id=t.id AND a.state='ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM public.production_loss_complements c WHERE c.complement_of_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM public.delivery_urgency_recoveries r WHERE r.recovery_of_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM public.of_component_requirements c
          WHERE c.component_of_id=t.id AND c.status IN ('OPEN','COVERED'))
      ORDER BY t.date_fin_prevue NULLS LAST,t.id LIMIT 30`,
    [ofId,demand.demandOfId,demand.articleId,demand.pieceId,demand.versionId,demand.clientId])).rows;
    demands.push({ ...demand, candidates });
  }
  return { demands, assignments, settlementPending: false };
}

export async function replayShortfall(tx: Db, ofId: number, body: ProductionLossCommand, audit: AuditContext) {
  const existing = (await tx.query<{ ofId: number; evidence: { request?: unknown }; mode: "DRAFT" | "TRANSFER" }>(
    `SELECT target_of_id::int AS "ofId",evidence,mode FROM public.production_shortfall_assignments WHERE request_key=$1::uuid`,
    [body.idempotencyKey],
  )).rows[0];
  if (!existing) return null;
  if (materialPropertiesFingerprint(existing.evidence.request) !== materialPropertiesFingerprint({ ofId, body, actor: audit.user_id }))
    throw new HttpError(409, "IDEMPOTENCY_CONFLICT", "Cette clé correspond à une autre décision de reliquat.");
  return { ofId: existing.ofId, mode: existing.mode, replayed: true };
}

export async function writeShortfallAssignment(
  tx: PoolClient, ofId: number, demand: Demand, body: ProductionLossCommand, audit: AuditContext,
) {
  const targetId = body.targetOfId ?? (await createRecursiveOrdresFabrication(tx, {
    source_type: "MANUAL", commande_id: demand.commandId, commande_numero: null,
    commande_ligne_id: demand.lineId, livraison_affaire_id: demand.affaireId, client_id: demand.clientId,
    root_article_id: demand.articleId, root_piece_technique_id: demand.pieceId, root_pinned_version_id: demand.versionId,
    qty_to_produce: body.quantity, user_id: audit.user_id, force_preparation: true,
  })).root_of_id;
  const mode = body.targetOfId ? "TRANSFER" : "DRAFT";
  const evidence = { request: { ofId, body, actor: audit.user_id }, demand: demand };
  await tx.query(`INSERT INTO public.production_shortfall_assignments
    (finished_of_id,demand_of_id,target_of_id,allocation_id,mode,quantity,request_key,evidence,created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7::uuid,$8::jsonb,$9)`, [
    ofId,demand.demandOfId,targetId,demand.allocationId,mode,body.quantity,body.idempotencyKey,JSON.stringify(evidence),audit.user_id,
  ]);
  await preparationAudit(tx,audit,ofId,"production.of.shortfall.assign",{
    targetOfId:targetId, allocationId:demand.allocationId, demandOfId:demand.demandOfId, quantity:body.quantity, mode,
    operation:body.operationId,reason:body.reason,
  });
  await preparationAudit(tx,audit,targetId,"production.of.shortfall.cover",{sourceOfId:ofId,allocationId:demand.allocationId,quantity:body.quantity,mode});
  return { ofId: targetId, mode, replayed: false };
}
