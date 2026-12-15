import { mayReceiveProductionSql } from "./receipt-print-safety"
import { packagingForOfSql, planReceiptLabels, quarantineBatches } from "./receipt-packaging.repository"
import {assemblySnapshotSql, readAssemblyOutputBlock} from "./assembly-output.repository"
import { internalReceiptLocation, receiptPieceIdentitySql } from "./internal-receipt-location";
import { readOfDeliveryAffairs } from "./of-document-commercial.repository";
import type { PoolClient } from "pg";
import { createHash, randomUUID } from "crypto";

import pool from "../../../config/database";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { resolveArticleStockUnit } from "../../../shared/stock-unit.repository";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import type { AuditContext } from "./production.repository";
import {
  enqueueProductionOfChanged,
  productionRealtimeActionFromAudit,
} from "./production-realtime.repository";
import type { OfReceiptBodyDTO } from "../validators/production.validators";
import { ofStatutAllowsReceipt, type OfStatut } from "../domain/of-status";
import { assertOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository";
import { reconcileOrdersForQualityEvidence } from "../../commande-client/repository/commande-quality-milestone.repository";
import { allocateReceivedQuantity } from "../domain/consolidation-rules";
import { reserveProducedDeliveryDemands } from "./receipt-delivery-reservations.repository";
import { assertReceiptLaneAssignmentsInstalled, calculateReceiptLaneAssignment, recordReceiptLaneAssignment, registerReceiptLaneIntent, snapshotReceiptReservations } from "./receipt-lane-assignments.repository";
import type { ReceiptLaneDistribution } from "../domain/receipt-lane-distribution";
import { formatCumpDecimal, parseCumpDecimal } from "../../stock/domain/cump-decimal";
import { getActiveStockLaneDestinationsTx, lockStockLaneTopology } from "../../stock/repository/stock-lane-routing.repository";
import { routeReceiptLaneDistributionTx } from "../../stock/repository/receipt-lane-transfer.repository";
import { reserveUrgencyRecoveryReceiptTx } from "./urgency-recovery-receipt.repository";
import { resolveReceiptArticle } from "./production-receipt-unit.repository";
import { readSymmetricOfMemberTx } from "./symmetric-of-split.repository";
import { reconcileReleasedConsolidationLot, reserveProducedComponentForParentOf, reserveReleasedReceiptOutput } from "./production-receipt-lot-reconciliation.repository";
export { reconcileReleasedConsolidationLot, reserveProducedComponentForParentOf, reserveProducedQtyForCommandeLine } from "./production-receipt-lot-reconciliation.repository";
export {
  repoGetOfReceiptContext,
  repoGetOfTraceability,
} from "./production-receipts.read-model.repository";
export type {
  OfReceiptContext,
  OfTraceability,
} from "./production-receipts.read-model.repository";

export type OfReceiptResult = {
  receipt_id: string;
  lot_id: string;
  lot_code: string;
  stock_movement_id: string;
  movement_no: string;
  qty_ok: number;
  qty_scrap: number;
  qty_rework: number;
  quality_status: string;
  reservation_id: string | null;
  reserved_qty: number;
  auto_reserved_qty: number;
  available_qty: number;
  message: string;
  non_conformity_id: string | null;
  idempotent_replay: boolean;
  lane_distribution?: ReceiptLaneDistribution | null;
  label_batches?: OfReceiptBodyDTO["label_batches"];
};

function movementNoFromSeq(n: number): string {
  const padded = String(n).padStart(8, "0");
  return `SM-${padded}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function receiptRequestHash(ofId: number, body: OfReceiptBodyDTO): string {
  return createHash("sha256").update(canonicalJson({ of_id: ofId, ...body })).digest("hex");
}

async function reserveMovementNo(client: Pick<PoolClient, "query">): Promise<string> {
  const res = await client.query<{ n: string }>("SELECT nextval('public.stock_movement_no_seq')::text AS n");
  const raw = res.rows[0]?.n;
  const n = raw ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new Error("Failed to reserve stock movement number");
  return movementNoFromSeq(n);
}

async function insertAuditLog(tx: Pick<PoolClient, "query">, audit: AuditContext, entry: {
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details?: Record<string, unknown> | null;
}) {
  const body: CreateAuditLogBodyDTO = {
    event_type: "ACTION",
    action: entry.action,
    page_key: audit.page_key,
    entity_type: entry.entity_type,
    entity_id: entry.entity_id,
    path: audit.path,
    client_session_id: audit.client_session_id,
    details: entry.details ?? null,
  };

  const inserted = await repoInsertAuditLog({
    user_id: audit.user_id,
    body,
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  });
  if (entry.entity_type === "ordres_fabrication" && entry.entity_id) {
    if (!inserted) throw new Error("PRODUCTION_RECEIPT_AUDIT_INSERT_FAILED");
    await enqueueProductionOfChanged(tx, {
      ofId: entry.entity_id,
      auditId: inserted.id,
      action: productionRealtimeActionFromAudit(entry.action),
      occurredAt: inserted.created_at,
    });
  }
}

export async function resolveUnitIdForArticle(
  client: Pick<PoolClient, "query">,
  articleId: string,
  preferredUnitCode: string | null | undefined
): Promise<{ unit_id: string; unit_code: string }> {
  return resolveArticleStockUnit(client, articleId, preferredUnitCode, {
    articleLookupLimit: 1,
    missingUnit: {
      error: () => new HttpError(422, "UNIT_REQUIRED", "Veuillez renseigner l'unite pour la mise en stock"),
    },
    unknownUnitError: () => new HttpError(422, "UNIT_NOT_FOUND", "Unite inconnue"),
  });
}

async function resolveEmplacementByLocationId(
  client: Pick<PoolClient, "query">,
  locationId: string
): Promise<{ magasin_id: string; emplacement_id: number; location_id: string; warehouse_id: string }> {
  const res = await client.query<{ magasin_id: string; emplacement_id: number; location_id: string; warehouse_id: string; magasin_is_active: boolean }>(
    `
      SELECT
        e.magasin_id::text AS magasin_id,
        e.id::bigint AS emplacement_id,
        e.location_id::text AS location_id,
        l.warehouse_id::text AS warehouse_id,
        COALESCE(m.is_active, true) AS magasin_is_active
      FROM public.emplacements e
      JOIN public.locations l ON l.id = e.location_id
      LEFT JOIN public.magasins m ON m.id = e.magasin_id
      WHERE e.location_id = $1::uuid
      LIMIT 1
    `,
    [locationId]
  );

  const row = res.rows[0] ?? null;
  if (!row) throw new HttpError(400, "INVALID_LOCATION", "Emplacement introuvable pour ce lieu (location_id)");
  if (!row.magasin_is_active) throw new HttpError(409, "MAGASIN_INACTIVE", "Le magasin selectionne est desactive");

  return {
    magasin_id: row.magasin_id,
    emplacement_id: Number(row.emplacement_id),
    location_id: row.location_id,
    warehouse_id: row.warehouse_id,
  };
}

async function ensureInternalOrderReceiptDestination(
  client: Pick<PoolClient, "query">,
  params: { location_code: string; actor_user_id: number }
): Promise<{ magasin_id: string; emplacement_id: number; location_id: string; warehouse_id: string }> {
  const clientCode = params.location_code.trim();
  const owner = clientCode === "CRP" ? "CRP" : `client ${clientCode}`;
  if (!clientCode) {
    throw new HttpError(422, "INTERNAL_ORDER_CLIENT_CODE_REQUIRED", "La pièce technique doit porter un numéro client pour définir son emplacement NEW-PF.");
  }

  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`internal-stock-destination:${clientCode}`]);
  const magasinRes = await client.query<{ id: string; warehouse_id: string; code: string }>(
    `
      SELECT id::text AS id, warehouse_id::text AS warehouse_id, COALESCE(code, code_magasin)::text AS code
      FROM public.magasins
      WHERE COALESCE(code, code_magasin) = 'NEW-PF'
        AND is_active = true
      LIMIT 1
      FOR UPDATE
    `
  );
  const magasin = magasinRes.rows[0] ?? null;
  if (!magasin?.warehouse_id) {
    throw new HttpError(503, "NEW_PF_MAGASIN_REQUIRED", "Le magasin actif NEW-PF doit être configuré et lié à un entrepôt.");
  }

  const locationCode = `NEW-PF-${clientCode}`;
  const locationRes = await client.query<{ id: string }>(
    `
      INSERT INTO public.locations (warehouse_id, code, description)
      VALUES ($1::uuid,$2,$3)
      ON CONFLICT (warehouse_id, code)
      DO UPDATE SET description = COALESCE(public.locations.description, EXCLUDED.description)
      RETURNING id::text AS id
    `,
    [magasin.warehouse_id, locationCode, `Stock produit fini ${owner}`]
  );
  const locationId = locationRes.rows[0]?.id;
  if (!locationId) throw new Error("Failed to ensure internal order stock location");

  const emplacementRes = await client.query<{ id: number; location_id: string | null }>(
    `
      INSERT INTO public.emplacements (
        magasin_id, code, name, is_scrap, is_active, location_id,
        location_type, allow_inbound, allow_outbound, restrictions, created_by, updated_by
      )
      VALUES ($1::uuid,$2,$3,false,true,$4::uuid,'STORAGE',true,true,'{}'::jsonb,$5,$5)
      ON CONFLICT (magasin_id, code)
      DO UPDATE SET
        location_id = COALESCE(public.emplacements.location_id, EXCLUDED.location_id),
        updated_at = now(),
        updated_by = EXCLUDED.updated_by
      WHERE public.emplacements.is_active AND public.emplacements.allow_inbound
        AND NOT public.emplacements.is_scrap AND public.emplacements.location_type = 'STORAGE'
      RETURNING id::int AS id, location_id::text AS location_id
    `,
    [magasin.id, clientCode, clientCode === "CRP" ? "Produits finis CRP" : `Client ${clientCode}`, locationId, params.actor_user_id]
  );
  const emplacement = emplacementRes.rows[0] ?? null;
  if (!emplacement || emplacement.location_id !== locationId) {
    throw new HttpError(409, "INTERNAL_ORDER_DESTINATION_CONFLICT", `L'emplacement NEW-PF ${clientCode} est indisponible ou lié à un autre lieu de stock.`);
  }

  return {
    magasin_id: magasin.id,
    emplacement_id: Number(emplacement.id),
    location_id: locationId,
    warehouse_id: magasin.warehouse_id,
  };
}

async function ensureStockLevel(
  client: Pick<PoolClient, "query">,
  args: {
    article_id: string;
    unit_id: string;
    warehouse_id: string;
    location_id: string;
    actor_user_id: number;
  }
): Promise<string> {
  const existing = await client.query<{ id: string; unit_id: string; warehouse_id: string }>(
    `
      SELECT
        id::text AS id,
        unit_id::text AS unit_id,
        warehouse_id::text AS warehouse_id
      FROM public.stock_levels
      WHERE article_id = $1::uuid AND location_id = $2::uuid
    `,
    [args.article_id, args.location_id]
  );
  const row = existing.rows[0] ?? null;
  if (row) {
    if (row.unit_id !== args.unit_id) throw new HttpError(409, "STOCK_LEVEL_UNIT_MISMATCH", "Stock level unit mismatch");
    if (row.warehouse_id !== args.warehouse_id) throw new HttpError(409, "STOCK_LEVEL_WAREHOUSE_MISMATCH", "Stock level warehouse mismatch");
    return row.id;
  }

  await client.query(
    `
      INSERT INTO public.stock_levels (
        article_id, unit_id, warehouse_id, location_id,
        managed_in_stock,
        created_by, updated_by
      )
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,true,$5,$5)
      ON CONFLICT (article_id, location_id) DO NOTHING
    `,
    [args.article_id, args.unit_id, args.warehouse_id, args.location_id, args.actor_user_id]
  );

  const after = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM public.stock_levels WHERE article_id = $1::uuid AND location_id = $2::uuid`,
    [args.article_id, args.location_id]
  );
  const id = after.rows[0]?.id;
  if (!id) throw new Error("Failed to ensure stock level");
  return id;
}

async function ensureStockBatchId(client: Pick<PoolClient, "query">, args: { stock_level_id: string; lot_id: string }): Promise<string> {
  const lot = await client.query<{ lot_code: string }>(`SELECT lot_code FROM public.lots WHERE id = $1::uuid`, [args.lot_id]);
  const lotCode = lot.rows[0]?.lot_code;
  if (!lotCode) throw new HttpError(400, "INVALID_LOT", "Lot introuvable");

  await client.query(
    `
      INSERT INTO public.stock_batches (stock_level_id, batch_code, lot_id)
      VALUES ($1::uuid,$2,$3::uuid)
      ON CONFLICT (stock_level_id, batch_code) DO NOTHING
    `,
    [args.stock_level_id, lotCode, args.lot_id]
  );

  const b = await client.query<{ id: string; lot_id: string | null }>(
    `SELECT id::text AS id, lot_id::text AS lot_id
     FROM public.stock_batches
     WHERE stock_level_id = $1::uuid AND batch_code = $2
     FOR UPDATE`,
    [args.stock_level_id, lotCode]
  );
  const row = b.rows[0] ?? null;
  const id = row?.id;
  if (!id) throw new Error("Failed to ensure stock batch");
  if (row.lot_id && row.lot_id !== args.lot_id) {
    throw new HttpError(409, "STOCK_BATCH_LOT_MISMATCH", "Le lot de stock est deja rattache a un autre lot interne");
  }
  if (!row.lot_id) {
    await client.query(`UPDATE public.stock_batches SET lot_id = $2::uuid WHERE id = $1::uuid`, [id, args.lot_id]);
  }
  return id;
}

async function insertMovementEvent(client: Pick<PoolClient, "query">, args: {
  movement_id: string;
  event_type: string;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  user_id: number;
}) {
  await client.query(
    `
      INSERT INTO public.stock_movement_event_log (
        stock_movement_id,
        event_type,
        old_values,
        new_values,
        user_id,
        created_by,
        updated_by
      )
      VALUES ($1::uuid,$2,$3::jsonb,$4::jsonb,$5,$5,$5)
    `,
    [args.movement_id, args.event_type, args.old_values, args.new_values, args.user_id]
  );
}

type CreateOfReceipt = {
  of_id: number;
  body: OfReceiptBodyDTO;
  idempotency_key: string;
  audit: AuditContext;
  treatmentReturn?: true;
};

export async function repoCreateOfReceipt(params: CreateOfReceipt): Promise<OfReceiptResult> {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, tx => createOfReceiptTx(tx, params));
}

export async function createOfReceiptTx(client: PoolClient, params: CreateOfReceipt): Promise<OfReceiptResult> {
    const inspection = params.body.receipt_inspection;
    if (inspection && (params.treatmentReturn || params.body.lot_mode !== "NEW" ||
      (inspection === "CONFORME"
        ? params.body.quality_status !== "LIBERE" || params.body.qty_scrap > 0 || params.body.qty_rework > 0
        : params.body.quality_status !== "QUARANTAINE"))) {
      throw new HttpError(422, "PRODUCTION_RECEIPT_INSPECTION_INVALID", "Le résultat du contrôle ne correspond pas à cette réception.");
    }
  const requestHash = receiptRequestHash(params.of_id, params.body);
    await lockStockLaneTopology(client);
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `of-receipt:${params.audit.user_id}:${params.idempotency_key}`,
    ]);

    const replayRes = await client.query<{ request_hash: string; result_payload: OfReceiptResult }>(
      `
        SELECT request_hash, result_payload
        FROM public.of_receipts
        WHERE actor_user_id = $1
          AND idempotency_key = $2
        LIMIT 1
      `,
      [params.audit.user_id, params.idempotency_key]
    );
    const replay = replayRes.rows[0] ?? null;
    if (replay) {
      if (replay.request_hash !== requestHash) {
        throw new HttpError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "Cette cle d'idempotence a deja ete utilisee avec un contenu different."
        );
      }
      // Extend the response representation without rewriting immutable historical evidence.
      const result = replay.result_payload;
      const reserved = result.auto_reserved_qty ?? result.reserved_qty;
      return { ...result, auto_reserved_qty: reserved,
        available_qty: result.available_qty ?? (result.quality_status === "LIBERE" ? Math.max(0, result.qty_ok - reserved) : 0),
        message: result.message ?? (result.quality_status === "LIBERE" ? "Mise au stock enregistrée." : "Mise au stock enregistrée. En attente de libération qualité."),
        idempotent_replay: true };
    }
    await assertReceiptLaneAssignmentsInstalled(client);

    const ofRes = await client.query<{
      numero: string;
      piece_technique_id: string;
      article_id: string | null;
      affaire_id: number | null;
      commande_id: number | null;
      commande_ligne_id: number | null;
      piece_technique_version_id: string | null;
      order_type: string | null;
      internal_order_purpose: string | null;
      packaging_policy: unknown;
      client_code: string | null;
      own_product: boolean | null;
      has_assembly: boolean;
      quantite_bonne: number;
      statut: string;
      updated_at: string;
    }>(
      `
        SELECT
          fabrication.numero,
        ${packagingForOfSql("fabrication")} AS packaging_policy,
          fabrication.piece_technique_id::text AS piece_technique_id,
          fabrication.article_id::text AS article_id,
          fabrication.affaire_id::bigint::int AS affaire_id,
          fabrication.commande_id::bigint::int AS commande_id,
          fabrication.commande_ligne_id::bigint::int AS commande_ligne_id,
          fabrication.piece_technique_version_id::text AS piece_technique_version_id,
          commande.order_type::text AS order_type,
          commande.internal_order_purpose::text AS internal_order_purpose,
          ${receiptPieceIdentitySql},
        ${assemblySnapshotSql("fabrication")} AS has_assembly,
          fabrication.quantite_bonne::float8 AS quantite_bonne,
          fabrication.statut::text AS statut,
          fabrication.updated_at::text AS updated_at
        FROM public.ordres_fabrication fabrication
        JOIN public.pieces_techniques pt ON pt.id = fabrication.piece_technique_id
        LEFT JOIN public.clients piece_client ON piece_client.client_id = pt.client_id
        LEFT JOIN public.commande_client commande ON commande.id = fabrication.commande_id
        WHERE fabrication.id = $1::bigint
        FOR UPDATE OF fabrication FOR SHARE OF pt
      `,
      [params.of_id]
    );
    const ofRow = ofRes.rows[0] ?? null;
    if (!ofRow) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable");
    const symmetricMember = await readSymmetricOfMemberTx(client, params.of_id);
    if (symmetricMember?.member_role === "COMMON")
      throw new HttpError(409, "SYMMETRIC_SPLIT_COMMON_RECEIPT", "Réceptionnez les références gauche et droite sur leurs OF respectifs.");
    if (symmetricMember && symmetricMember.released_quantity === null)
      throw new HttpError(409, "SYMMETRIC_SPLIT_WAITING", "Confirmez la séparation sur l’OF commun avant la réception.");

    if (Date.parse(ofRow.updated_at) !== Date.parse(params.body.expected_of_updated_at)) {
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "L'OF a ete modifie depuis l'apercu. Rechargez les donnees avant de confirmer.",
        { expected: params.body.expected_of_updated_at, actual: ofRow.updated_at }
      );
    }

    // #170 : pas de réception sur un OF annulé/clôturé/non démarré.
    const ofStatut = ofRow.statut as OfStatut;
    if (!ofStatutAllowsReceipt(ofStatut)) {
      throw new HttpError(
        409,
        "OF_RECEIPT_STATUS_INVALID",
        `Impossible d'enregistrer une réception sur un OF au statut ${ofStatut}.`,
        { statut: ofStatut }
      );
    }

    if (ofRow.has_assembly) {
      const problem=await readAssemblyOutputBlock(client,params.of_id,Number(ofRow.quantite_bonne));
      if(problem)throw new HttpError(409,"ASSEMBLY_OUTPUT_NOT_JUSTIFIED",problem);
    }

    // #170 : la réception est bornée par la quantité restante, recalculée DANS
    // la transaction après verrou de l'OF — deux réceptions concurrentes se
    // sérialisent sur ce verrou et la seconde est refusée si elle déborde.
    const receivedRes = await client.query<{ received: number }>(
      `SELECT COALESCE(SUM(qty_ok), 0)::float8 AS received FROM public.of_output_lots WHERE of_id = $1::bigint`,
      [params.of_id]
    );
    const alreadyReceived = Number(receivedRes.rows[0]?.received ?? 0);
    const receivable = Math.max(0, Math.min(Number(ofRow.quantite_bonne),
      symmetricMember?.released_quantity ?? Infinity) - alreadyReceived);
    if (params.body.qty_ok > receivable + 1e-9) {
      throw new HttpError(
        422,
        "OF_RECEIPT_EXCEEDS_RECEIVABLE",
        `Quantité reçue (${params.body.qty_ok}) supérieure au restant à réceptionner (${receivable}).`,
        { requested: params.body.qty_ok, receivable, already_received: alreadyReceived, quantite_bonne: Number(ofRow.quantite_bonne) }
      );
    }

    const article = await resolveReceiptArticle(client, ofRow, params.body.unite);
    if (params.body.article_id && params.body.article_id !== article.id) {
      throw new HttpError(400, "ARTICLE_MISMATCH", "L'article selectionne ne correspond pas a la piece technique de l'OF");
    }

    const isInternalOrder = ofRow.order_type === "INTERNE";
    const automaticLocation = inspection === "CONFORME" && !isInternalOrder
      ? (await getActiveStockLaneDestinationsTx(client))?.find(destination => destination.lane === "FREE")?.location_id
      : undefined;
    const receiptLocation = automaticLocation ?? params.body.location_id;
    const map = isInternalOrder && !params.treatmentReturn
      ? await ensureInternalOrderReceiptDestination(client, {
          location_code: internalReceiptLocation(ofRow) ?? "",
          actor_user_id: params.audit.user_id,
        })
      : receiptLocation
        ? await resolveEmplacementByLocationId(client, receiptLocation)
        : (() => {
            throw new HttpError(422, "RECEIPT_LOCATION_REQUIRED", "Sélectionnez l'emplacement de mise en stock.");
          })();
    const stockLevelId = await ensureStockLevel(client, {
      article_id: article.id,
      unit_id: article.unit_id,
      warehouse_id: map.warehouse_id,
      location_id: map.location_id,
      actor_user_id: params.audit.user_id,
    });

    let lotId: string;
    let lotCode: string;
    let qualityDecision: Awaited<ReturnType<typeof assertOperationalLotQualityEligibility>> | null = null;
    if (params.body.lot_mode === "EXISTING") {
      const rawLotId = params.body.lot_id ?? null;
      if (!rawLotId) throw new HttpError(422, "LOT_REQUIRED", "Veuillez selectionner un lot");
      const lot = await client.query<{ id: string; lot_code: string; lot_status: string | null; piece_technique_version_id: string | null }>(
        `
          SELECT id::text AS id, lot_code, lot_status, piece_technique_version_id::text AS piece_technique_version_id
          FROM public.lots
          WHERE id = $1::uuid AND article_id = $2::uuid
            AND ${mayReceiveProductionSql("lots")}
          LIMIT 1 FOR UPDATE
        `,
        [rawLotId, article.id]
      );
      const row = lot.rows[0] ?? null;
      if (!row) throw new HttpError(400, "INVALID_LOT", "Ce lot est introuvable ou réservé au traitement d’un écart fournisseur. Choisissez un autre lot.");

      if (
        row.piece_technique_version_id
        && ofRow.piece_technique_version_id
        && row.piece_technique_version_id !== ofRow.piece_technique_version_id
      ) {
        throw new HttpError(
          409,
          "LOT_TECHNICAL_VERSION_MISMATCH",
          "Ce lot appartient à un autre indice technique et ne peut pas recevoir cette production."
        );
      }
      if (!row.piece_technique_version_id && ofRow.piece_technique_version_id) {
        await client.query(
          `UPDATE public.lots
           SET piece_technique_version_id = $2::uuid, updated_at = now(), updated_by = $3
           WHERE id = $1::uuid AND piece_technique_version_id IS NULL`,
          [row.id, ofRow.piece_technique_version_id, params.audit.user_id]
        );
      }

      const lotStatus = row.lot_status ?? "LIBERE";
      if (lotStatus !== params.body.quality_status) {
        throw new HttpError(
          409,
          "LOT_QUALITY_STATUS_MISMATCH",
          `Le lot existant est au statut ${lotStatus}; la reception demandee est ${params.body.quality_status}.`
        );
      }

      if (params.body.quality_status === "LIBERE") {
        qualityDecision = await assertOperationalLotQualityEligibility({
          client,
          lotId: row.id,
          qty: params.body.qty_ok,
          purpose: "RESERVE",
        });
      }

      lotId = row.id;
      lotCode = row.lot_code;
    } else {
      if (params.body.quality_status === "LIBERE" && inspection !== "CONFORME") {
        throw new HttpError(
          409,
          "QUALITY_RECEIPT_RELEASE_REQUIRES_CONTROL",
          "Confirmez le contrôle visuel et dimensionnel à la réception du nouveau lot."
        );
      }
      if (params.body.lot_number?.trim()) {
        throw new HttpError(400, "LOT_CODE_SERVER_MANAGED", "Le numéro de lot interne est attribué automatiquement.");
      }
      const code = await generateTransactionalBusinessCode(client, { prefix: "LOT" });
      try {
        const ins = await client.query<{ id: string }>(
          `
            INSERT INTO public.lots (
              article_id, lot_code, lot_status, lot_status_note, notes,
              piece_technique_version_id, created_by, updated_by
            )
            VALUES ($1::uuid,$2,$3,$4,$5,$6::uuid,$7,$7)
            RETURNING id::text AS id
          `,
          [
            article.id,
            code,
            params.body.quality_status,
            params.body.quality_reason ?? null,
            params.body.commentaire ?? null,
            ofRow.piece_technique_version_id,
            params.audit.user_id,
          ]
        );
        const id = ins.rows[0]?.id;
        if (!id) throw new Error("Failed to create lot");
        lotId = id;
        lotCode = code;
      } catch (err) {
        const e = err as { code?: unknown } | null;
        if (e?.code === "23505") {
          throw new HttpError(409, "LOT_EXISTS", "Un lot avec ce numero existe deja pour cet article");
        }
        throw err;
      }
    }

    const stockBatchId = await ensureStockBatchId(client, { stock_level_id: stockLevelId, lot_id: lotId });
    const movementNo = await reserveMovementNo(client);

    const movementIns = await client.query<{ id: string }>(
      `
        INSERT INTO public.stock_movements (
          movement_type,
          article_id,
          stock_level_id,
          stock_batch_id,
          qty,
          currency,
          notes,
          user_id,
          movement_no,
          status,
          effective_at,
          source_document_type,
          source_document_id,
          reason_code,
          idempotency_key,
          created_by,
          updated_by
        )
        VALUES (
          'IN'::public.movement_type,
          $1::uuid,
          $2::uuid,
          $3::uuid,
          $4,
          'EUR',
          $5,
          $6,
          $7,
          'DRAFT',
          now(),
          'OF',
          $8,
          'OF_RECEIPT',
          $9,
          $6,
          $6
        )
        RETURNING id::text AS id
      `,
      [
        article.id,
        stockLevelId,
        stockBatchId,
        params.body.qty_ok,
        params.body.commentaire ?? null,
        params.audit.user_id,
        movementNo,
        String(params.of_id),
        `of-receipt:${params.audit.user_id}:${params.idempotency_key}`,
      ]
    );
    const movementId = movementIns.rows[0]?.id;
    if (!movementId) throw new Error("Failed to create stock movement");

    await client.query(
      `
        INSERT INTO public.stock_movement_lines (
          movement_id,
          line_no,
          article_id,
          lot_id,
          qty,
          unite,
          dst_magasin_id,
          dst_emplacement_id,
          note,
          created_by,
          updated_by
        )
        VALUES ($1::uuid,1,$2::uuid,$3::uuid,$4,$5,$6::uuid,$7::bigint,$8,$9,$9)
      `,
      [
        movementId,
        article.id,
        lotId,
        params.body.qty_ok,
        article.unite,
        map.magasin_id,
        map.emplacement_id,
        params.body.commentaire ?? null,
        params.audit.user_id,
      ]
    );

    await insertMovementEvent(client, {
      movement_id: movementId,
      event_type: "CREATED",
      old_values: null,
      new_values: { status: "DRAFT", movement_type: "IN", movement_no: movementNo },
      user_id: params.audit.user_id,
    });

    await client.query(
      `
        UPDATE public.stock_movements
        SET
          status = 'POSTED',
          posted_at = now(),
          posted_by = $2,
          updated_at = now(),
          updated_by = $2
        WHERE id = $1::uuid
      `,
      [movementId, params.audit.user_id]
    );

    await insertMovementEvent(client, {
      movement_id: movementId,
      event_type: "POSTED",
      old_values: { status: "DRAFT" },
      new_values: { status: "POSTED" },
      user_id: params.audit.user_id,
    });

    await client.query(
      `
        INSERT INTO public.of_output_lots (
          of_id,
          lot_id,
          qty_ok,
          qty_scrap,
          qty_rework,
          created_by,
          updated_by
        )
        VALUES ($1::bigint,$2::uuid,$3,$4,$5,$6,$6)
        ON CONFLICT (of_id, lot_id)
        DO UPDATE SET
          qty_ok = public.of_output_lots.qty_ok + EXCLUDED.qty_ok,
          qty_scrap = public.of_output_lots.qty_scrap + EXCLUDED.qty_scrap,
          qty_rework = public.of_output_lots.qty_rework + EXCLUDED.qty_rework,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
      `,
      [
        params.of_id,
        lotId,
        params.body.qty_ok,
        params.body.qty_scrap,
        params.body.qty_rework,
        params.audit.user_id,
      ]
    );

    let nonConformityId: string | null = null;
    if (inspection === "NON_CONFORME" || params.body.quality_status === "BLOQUE" || params.body.qty_scrap > 0 || params.body.qty_rework > 0) {
      const ncRes = await client.query<{ id: string }>(
        `
          INSERT INTO public.non_conformity (
            affaire_id,
            of_id,
            piece_technique_id,
            lot_id,
            description,
            severity,
            status,
            detected_by,
            created_by,
            updated_by
          )
          VALUES (
            $1::bigint,
            $2::bigint,
            $3::uuid,
            $4::uuid,
            $5,
            $6::public.quality_nc_severity,
            'OPEN'::public.quality_nc_status,
            $7,
            $7,
            $7
          )
          RETURNING id::text AS id
        `,
        [
          ofRow.affaire_id,
          params.of_id,
          ofRow.piece_technique_id,
          lotId,
          params.body.quality_reason ??
            `Ecart constate a la reception de production: rebut ${params.body.qty_scrap}, retouche ${params.body.qty_rework}.`,
          params.body.quality_status === "BLOQUE" ? "MAJOR" : "MINOR",
          params.audit.user_id,
        ]
      );
      nonConformityId = ncRes.rows[0]?.id ?? null;
      if (!nonConformityId) throw new Error("Failed to create production non-conformity");
    }

    const receiptId = randomUUID();
    if (inspection === "CONFORME") {
      const reference = await generateTransactionalBusinessCode(client, { prefix: "CQ" });
      const description = "Contrôle visuel et dimensionnel à la réception de production";
      const control = (await client.query<{ id: string; correlation_id: string }>(`
        INSERT INTO public.quality_control (
          reference, of_id, piece_technique_id, lot_id, article_id, control_type, trigger_type,
          source_type, source_id, status, result, verdict, controlled_by, validated_by, validation_date,
          unite, qty_population, qty_controlled, qty_conforming, qty_released, comments, created_by, updated_by
        )
        VALUES ($1, $2::bigint, $3::uuid, $4::text::uuid, $5::uuid, 'RECEPTION', 'RECEPTION',
          'LOT', $4, 'VALIDATED', 'OK', 'CONFORME', $6, $6, now(), $7, $8, $8, $8, $8, $9, $6, $6)
        RETURNING id::text, correlation_id::text
      `, [reference, params.of_id, ofRow.piece_technique_id, lotId, article.id, params.audit.user_id,
        article.unite, params.body.qty_ok, description])).rows[0];
      await client.query(`
        INSERT INTO public.quality_release_decision (
          quality_control_id, decision, object_type, object_id, qty, unite, verdict,
          justification, decided_by, executed_by, preview_sha256, idempotency_key, correlation_id
        )
        VALUES ($1::uuid, 'FULL', 'LOT', $2, $3, $4, 'CONFORME', $5, $6, $6, $7, $8, $9::uuid)
      `, [control.id, lotId, params.body.qty_ok, article.unite, description,
        params.audit.user_id, requestHash, params.idempotency_key, control.correlation_id]);
      qualityDecision = await assertOperationalLotQualityEligibility({
        client, lotId, qty: params.body.qty_ok, unit: article.unite, purpose: "RESERVE",
      });
    }
    const reservationSnapshot = await snapshotReceiptReservations(client, stockBatchId);
    if (params.body.quality_status === "LIBERE") await reserveReleasedReceiptOutput(client, {
          receipt_id: receiptId, of_id: params.of_id, article_id: article.id, location_id: map.location_id,
          stock_level_id: stockLevelId, stock_batch_id: stockBatchId, lot_id: lotId,
          movement_id: movementId, qty_ok: params.body.qty_ok, actor_user_id: params.audit.user_id,
          quality_gate_already_held: qualityDecision !== null, order_type: ofRow.order_type,
          internal_order_purpose: ofRow.internal_order_purpose,
          commande_ligne_id: ofRow.commande_ligne_id, livraison_affaire_id: ofRow.affaire_id,
        });
    const allocation = params.body.quality_status === "LIBERE"
      ? await calculateReceiptLaneAssignment(client, stockBatchId, String(params.body.qty_ok), reservationSnapshot) : null;
    const laneDistribution = allocation ? await routeReceiptLaneDistributionTx(client, { receipt_id: receiptId,
      article_id: article.id, lot_id: lotId, stock_level_id: stockLevelId, stock_batch_id: stockBatchId,
      location_id: map.location_id, distribution: allocation,
      order_type: !params.treatmentReturn ? ofRow.order_type : null, internal_order_purpose: ofRow.internal_order_purpose }, params.audit) : null;
    const documentsOnLabels = new Map<number, number>();
    for (const batch of params.body.quality_status === "LIBERE" ? params.body.label_batches ?? [] : []) {
      if (batch.affaire_id) documentsOnLabels.set(batch.affaire_id,
        (documentsOnLabels.get(batch.affaire_id) ?? 0) + batch.pieces * batch.copies);
    }
    if (documentsOnLabels.size) {
      const deliveries = laneDistribution?.destinations.find(destination => destination.lane === "DELIVERY");
      const capacity = new Map<number, number>();
      if (deliveries) {
        const ids = deliveries.reservations.map(item => item.source_reservation_id ?? item.reservation_id);
        const addresses = (await client.query<{ id: string; affaire_id: number }>(
          "SELECT id::text,livraison_affaire_id::int AS affaire_id FROM public.stock_reservations WHERE id=ANY($1::uuid[])",
          [ids],
        )).rows;
        const affairsByReservation = new Map(addresses.map(row => [row.id, row.affaire_id]));
        for (const reservation of deliveries.reservations) {
          const affair = affairsByReservation.get(reservation.source_reservation_id ?? reservation.reservation_id);
          if (affair) capacity.set(affair, (capacity.get(affair) ?? 0) + Number(reservation.quantity));
        }
      } else if (!laneDistribution) {
        for (const affair of await readOfDeliveryAffairs(client, params.of_id)) {
          capacity.set(affair.affaire_id, (capacity.get(affair.affaire_id) ?? 0) + (affair.remaining_quantity ?? affair.quantity));
        }
      }
      if ([...documentsOnLabels].some(([affair, quantity]) => quantity > (capacity.get(affair) ?? 0))) {
        throw new HttpError(409, "OF_RECEIPT_LABEL_AFFAIRE", "Le nombre de pièces étiquetées pour une affaire dépasse sa quantité disponible pour cette réception.");
      }
    }
    if (params.body.label_batches && laneDistribution?.physical_routing_applied) {
      const expected = new Map(laneDistribution.destinations.map(destination => [
        destination.lane, parseCumpDecimal(destination.quantity),
      ]));
      for (const batch of params.body.label_batches) {
        if (!batch.lane || !expected.has(batch.lane))
          throw new HttpError(422, "OF_RECEIPT_LABEL_DESTINATION", "Choisissez la piste des étiquettes selon la répartition des pièces.");
        expected.set(batch.lane, expected.get(batch.lane)! - parseCumpDecimal(String(batch.pieces * batch.copies)));
      }
      if ([...expected.values()].some(quantity => quantity !== 0n)) {
        const quantities = laneDistribution.destinations.map(destination =>
          `${destination.location_label ?? destination.lane} : ${destination.quantity}`).join(" · ");
        throw new HttpError(409, "OF_RECEIPT_LABEL_DISTRIBUTION", `Répartition à corriger sur les étiquettes. ${quantities}.`);
      }
    }
    const reservedQuantity = laneDistribution?.destinations.reduce((sum, destination) =>
      sum + (destination.lane === "FREE" ? 0n : parseCumpDecimal(destination.quantity)), 0n) ?? 0n;

    const labelBatches = params.body.quality_status === "LIBERE"
      ? await planReceiptLabels(client, {
          policy: ofRow.packaging_policy, distribution: laneDistribution, quantity: params.body.qty_ok,
          manual: params.body.manual_bags?.map(bag => ({ ...bag, copies: 1 })) ?? params.body.label_batches,
        }) : quarantineBatches(ofRow.packaging_policy, params.body.qty_ok)
    const receiptResult: OfReceiptResult = {
      receipt_id: receiptId,
      lot_id: lotId,
      lot_code: lotCode,
      stock_movement_id: movementId,
      movement_no: movementNo,
      qty_ok: params.body.qty_ok,
      qty_scrap: params.body.qty_scrap,
      qty_rework: params.body.qty_rework,
      quality_status: params.body.quality_status,
      reservation_id: laneDistribution?.destinations.flatMap(destination => destination.reservations)[0]?.reservation_id ?? null,
      reserved_qty: Number(formatCumpDecimal(reservedQuantity)),
      auto_reserved_qty: Number(formatCumpDecimal(reservedQuantity)),
      available_qty: params.body.quality_status === "LIBERE"
        ? Number(formatCumpDecimal(parseCumpDecimal(String(params.body.qty_ok))
          - reservedQuantity)) : 0,
      message: inspection === "NON_CONFORME"
        ? "Écart transmis à la Qualité. Isolez les pièces avant la décision."
        : params.body.quality_status === "LIBERE" ? "Mise au stock enregistrée." : "Mise au stock enregistrée. En attente de libération qualité.",
      non_conformity_id: nonConformityId,
      idempotent_replay: false,
      lane_distribution: laneDistribution,
      ...(labelBatches ? { label_batches: labelBatches } : {}),
    };

    await client.query(
      `
        UPDATE public.ordres_fabrication
        SET updated_at = clock_timestamp(),
            updated_by = $2
        WHERE id = $1::bigint
      `,
      [params.of_id, params.audit.user_id]
    );

    await client.query(
      `
        INSERT INTO public.of_receipts (
          id,
          of_id,
          actor_user_id,
          idempotency_key,
          request_hash,
          request_payload,
          result_payload,
          expected_of_updated_at,
          qty_ok,
          qty_scrap,
          qty_rework,
          quality_status,
          quality_reason,
          location_id,
          lot_id,
          stock_level_id,
          stock_batch_id,
          stock_movement_id,
          reservation_id,
          non_conformity_id
        )
        VALUES (
          $1::uuid,$2::bigint,$3,$4,$5,$6::jsonb,$7::jsonb,$8::timestamptz,
          $9,$10,$11,$12,$13,$14::uuid,$15::uuid,$16::uuid,$17::uuid,$18::uuid,
          $19::uuid,$20::uuid
        )
      `,
      [
        receiptId,
        params.of_id,
        params.audit.user_id,
        params.idempotency_key,
        requestHash,
        params.body,
        receiptResult,
        params.body.expected_of_updated_at,
        params.body.qty_ok,
        params.body.qty_scrap,
        params.body.qty_rework,
        params.body.quality_status,
        params.body.quality_reason ?? null,
        map.location_id,
        lotId,
        stockLevelId,
        stockBatchId,
        movementId,
        receiptResult.reservation_id,
        nonConformityId,
      ]
    );

    await registerReceiptLaneIntent(client, receiptId);
    if (laneDistribution) await recordReceiptLaneAssignment(client, receiptId, laneDistribution, params.audit.user_id, qualityDecision);
    if (inspection === "CONFORME") {
      await reconcileOrdersForQualityEvidence(client, { of_id: params.of_id }, params.audit.user_id);
    }
    const automaticReservationIds = laneDistribution?.destinations.flatMap(destination => destination.reservations.map(item => item.reservation_id)) ?? [];
    await insertAuditLog(client, params.audit, {
      action: "production.of.receipt",
      entity_type: "ordres_fabrication",
      entity_id: String(params.of_id),
      details: {
        lot_id: lotId,
        lot_code: lotCode,
        qty_ok: params.body.qty_ok,
        qty_scrap: params.body.qty_scrap,
        qty_rework: params.body.qty_rework,
        quality_status: params.body.quality_status,
        receipt_inspection: inspection ?? null,
        quality_reason: params.body.quality_reason ?? null,
        location_id: map.location_id,
        receipt_id: receiptId,
        stock_movement_id: movementId,
        movement_no: movementNo,
        commande_ligne_id: ofRow.commande_ligne_id ?? null,
        article_id: article.id,
        auto_reservation_id: receiptResult.reservation_id,
        auto_reservation_ids: automaticReservationIds,
        auto_reserved_qty: Number(formatCumpDecimal(reservedQuantity)),
        non_conformity_id: nonConformityId,
        idempotency_key: params.idempotency_key,
        quality_gate: qualityDecision,
        lane_distribution: laneDistribution,
      },
    });

    return receiptResult;
}
