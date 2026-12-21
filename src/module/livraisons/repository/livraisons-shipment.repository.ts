import { matchManualOrderReservation } from "./manual-order-reservation.repository"
import crypto from "node:crypto"
import type { PoolClient } from "pg"

import pool from "../../../config/database"
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction"
import { captureShipmentPromises } from "../../affaire/repository/delivery-promises.repository"
import { enqueueEntityChanged } from "../../../shared/realtime/realtime-outbox.service"
import { HttpError } from "../../../utils/httpError"
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository"
import { assertOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository"
import { readFinalShipmentBlockers, syncCommandesAfterShipment } from "../../commande-client/repository/commande-fulfillment.repository"
import { hashStockCommand, normalizeIdempotencyKey } from "../../stock/domain/stock-command"
import {
  assertStockConsumptionAllowed,
  lockStockStates,
  stockTargetKey,
  type LockedStockState,
  type StockLockTarget,
} from "../../stock/repository/stock.repository"
import type {
  BonLivraisonDeliveryProof,
  BonLivraisonShipmentPreview,
  BonLivraisonShipResult,
  ShipmentPreviewAllocation,
  ShipmentPreviewBlocker,
  ShipmentPreviewPack,
} from "../types/livraisons.types"
import type {
  LivraisonProofBodyDTO,
  LegacyShipLivraisonBodyDTO,
} from "../validators/livraisons.validators"
import {
  deliveryLotIsConsumable,
  deliveryQuantitiesMatch,
  deliveryQuantityAvailable,
  shipmentConfirmationMatches,
  shipmentBillingBoundary,
  shipmentReceiptDecision,
} from "../domain/livraisons-policy"
import { isVerifiedCartAllocation } from "../domain/delivery-lot-verification"
import { isStrictHistoricalOldDeliveryGroup, type DeliveryQualityRelease } from "../domain/quality-release-gate"
import { repoGetDeliveryQualityRelease } from "./quality-release.repository"
import { queueCreationPdfArchive } from "../../../shared/authoritative-documents/authoritative-document.service"
import { buildShippedDeliveryArtifactInput } from "../services/delivery-authoritative-document"
import { readDeliveryContractBoundary } from "./delivery-contract-boundary.repository"
import {
  customerAcknowledgementBlocker,
  hasMissingCustomerAcknowledgement,
  readDeliveryCustomerAcknowledgementSources,
  type DeliveryAcknowledgementSource,
} from "./delivery-customer-acknowledgement.repository"
import { lockDeliveryPrepaymentSources, readDeliveryPrepaymentBoundary } from "./delivery-prepayment-boundary.repository"
import { withDeliveryReadSnapshot } from "./delivery-read-snapshot.repository"
import { enqueueIntercompanyMessageTx } from "../../entreprises/intercompany/intercompany-outbox.repository"

type Queryable = Pick<PoolClient, "query">

type HeaderRow = {
  id: string
  numero: string
  statut: "DRAFT" | "READY" | "SHIPPED" | "DELIVERED" | "CANCELLED"
  row_version: number
  shipping_version: number
  reservation_cart: boolean
  commande_id: string | null
  affaire_id: string | null
  order_type: string | null
  ar_sent_at: string | null
}

type LineRow = {
  id: string
  ordre: number
  quantite: number
  commande_ligne_id: number | null
  quantite_commandee: number | null
  quantite_expediee: number | null
  quantite_restante: number | null
}

type AllocationRow = {
  id: string
  bon_livraison_ligne_id: string
  line_order: number
  line_quantity: number
  article_id: string
  lot_id: string | null
  lot_code: string | null
  lot_article_id: string | null
  lot_status: string | null
  magasin_id: string | null
  stock_scope: "OLD" | "NEW" | null
  emplacement_id: number | null
  location_id: string | null
  stock_level_id: string | null
  stock_batch_id: string | null
  reservation_id: string | null
  reservation_status: string | null
  reservation_commande_ligne_affaire_allocation_id: number | null
  commande_ligne_affaire_allocation_id: number | null
  reservation_quantity: number | null
  reservation_consumed: number | null
  reservation_held?: boolean
  stock_movement_line_id: string | null
  quantite: number
  unite: string | null
  qty_on_hand: number | null
  qty_reserved: number | null
  qty_depreciated: number | null
  pick_confirmed: boolean
  pick_confirmed_at: string | null
  verified_by: number | null
  pick_reset: boolean
  verified_at: string | null
  verification_snapshot: unknown
  consumed_before_departure: number | null
}

type PreparationReservationPolicy = "EXACT" | "PARTIAL_CART"

type ShipmentSnapshot = {
  header: HeaderRow
  lines: LineRow[]
  allocations: AllocationRow[]
  document_pack: ShipmentPreviewPack | null
  acknowledgement_sources: DeliveryAcknowledgementSource[]
  final_shipment_blockers?: ShipmentPreviewBlocker[]
  contract_boundary: Awaited<ReturnType<typeof readDeliveryContractBoundary>>
  prepayment: Awaited<ReturnType<typeof readDeliveryPrepaymentBoundary>>
}

export { hasMissingCustomerAcknowledgement } from "./delivery-customer-acknowledgement.repository"

type AllocationGroup = {
  key: string
  article_id: string
  stock_level_id: string
  stock_batch_id: string | null
  lot_id: string | null
  magasin_id: string
  stock_scope: "OLD" | "NEW" | null
  emplacement_id: number
  unite: string | null
  quantity: number
  own_reserved: number
  allocations: AllocationRow[]
}

const EPSILON = 1e-9

async function enqueueIntercompanyShipmentDispatchedTx(
  tx: Queryable,
  input: { deliveryId: string; deliveryNumber: string; deliveryRevision: number; commandId: string | null; authoritativeSnapshot: { id: string; snapshotSha256: string } },
): Promise<void> {
  if (!input.commandId) return;
  const requests = await tx.query<{
    id: string; buyer_company_id: string; buyer_purchase_order_id: string; buyer_sales_order_id: string; relation_id: string | null; revision: number;
  }>(
    `SELECT id::text AS id,buyer_company_id::text AS buyer_company_id,buyer_purchase_order_id,buyer_sales_order_id,
            relation_id::text AS relation_id,revision
       FROM public.cerp_intercompany_requests
      WHERE supplier_sales_order_id=$1::bigint
        AND state IN ('ACCEPTED','PARTIALLY_FULFILLED')
      FOR SHARE`,
    [input.commandId],
  );
  for (const request of requests.rows) {
    if (!request.relation_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.relation_id)) {
      throw new HttpError(409, "INTERCOMPANY_RELATION_SNAPSHOT_REQUIRED", "La demande inter-entreprises ne contient pas sa relation fournisseur figée.");
    }
    const lines = await tx.query<{
      buyer_sales_order_line_id: string; buyer_purchase_order_line_id: string; seller_delivery_line_id: string; quantity: string; unit: string;
    }>(
      `SELECT link.buyer_sales_order_line_id,link.buyer_purchase_order_line_id,
              delivery_line.id::text AS seller_delivery_line_id,
              delivery_line.quantite::text AS quantity,delivery_line.unite AS unit
         FROM public.bon_livraison_ligne delivery_line
         JOIN public.cerp_intercompany_order_line_links link
           ON link.request_id=$2::uuid AND link.supplier_sales_order_line_id=delivery_line.commande_ligne_id
        WHERE delivery_line.bon_livraison_id=$1::uuid
        ORDER BY delivery_line.ordre,delivery_line.id`,
      [input.deliveryId, request.id],
    );
    if (!lines.rows.length) continue;
    await enqueueIntercompanyMessageTx(tx, {
      destination_company_id: request.buyer_company_id,
      kind: "SHIPMENT_DISPATCHED",
      aggregate_id: `${request.id}:${input.deliveryId}`,
      revision: input.deliveryRevision,
      payload: {
        schema_version: 1,
        receipt_id: crypto.randomUUID(),
        relation_id: request.relation_id,
        buyer_sales_order_id: request.buyer_sales_order_id,
        buyer_purchase_order_id: request.buyer_purchase_order_id,
        seller_delivery_id: input.deliveryId,
        seller_delivery_number: input.deliveryNumber,
        dispatched_at: new Date().toISOString(),
        // This is the immutable authoritative *source* digest. It is not a
        // PDF byte checksum: the renderer archives those bytes asynchronously.
        document: { id: input.authoritativeSnapshot.id, kind: "AUTHORITATIVE_SNAPSHOT", snapshot_sha256: input.authoritativeSnapshot.snapshotSha256 },
        lines: lines.rows.map((line) => ({ ...line, quantity: Number(line.quantity) })),
      },
    });
  }
}

async function loadShipmentSnapshot(
  client: Queryable,
  bonLivraisonId: string,
  forUpdate = false
): Promise<ShipmentSnapshot | null> {
  if (forUpdate) await lockDeliveryPrepaymentSources(client, bonLivraisonId)
  const header = await client.query<HeaderRow>(
    `
      SELECT
        delivery.id::text AS id,
        delivery.numero,
        delivery.statut,
        delivery.row_version::int AS row_version,
      delivery.shipping_version::int AS shipping_version,
      EXISTS (SELECT 1 FROM public.bon_livraison_prepare_receipts receipt
        WHERE receipt.bon_livraison_id = delivery.id) AS reservation_cart,
        delivery.commande_id::text AS commande_id,
        delivery.affaire_id::text AS affaire_id,
        command.order_type,
        command.ar_sent_at::text AS ar_sent_at
      FROM public.bon_livraison delivery
      LEFT JOIN public.commande_client command ON command.id = delivery.commande_id
      WHERE delivery.id = $1::uuid
      ${forUpdate ? "FOR UPDATE OF delivery" : ""}
    `,
    [bonLivraisonId]
  )
  const row = header.rows[0] ?? null
  if (!row) return null

  const lines = await client.query<LineRow>(
    `
      SELECT
        line.id::text AS id,
        line.ordre,
        line.quantite::float8 AS quantite,
        line.commande_ligne_id,
        remainder.quantite_commandee::float8 AS quantite_commandee,
        remainder.quantite_expediee::float8 AS quantite_expediee,
        remainder.quantite_restante::float8 AS quantite_restante
      FROM public.bon_livraison_ligne line
      LEFT JOIN public.v_bon_livraison_reliquats_226 remainder
        ON remainder.commande_ligne_id = line.commande_ligne_id
      WHERE line.bon_livraison_id = $1::uuid
      ORDER BY line.ordre, line.id
      ${forUpdate ? "FOR UPDATE OF line" : ""}
    `,
    [bonLivraisonId]
  )

  const allocations = await client.query<AllocationRow>(
    `
      SELECT
        allocation.id::text AS id,
        allocation.bon_livraison_ligne_id::text AS bon_livraison_ligne_id,
        line.ordre AS line_order,
        line.quantite::float8 AS line_quantity,
        allocation.article_id::text AS article_id,
        allocation.lot_id::text AS lot_id,
        lot.lot_code,
        lot.article_id::text AS lot_article_id,
        lot.lot_status,
        allocation.magasin_id::text AS magasin_id,
        CASE WHEN lot.origin_stock_scope='OLD' THEN 'OLD' ELSE COALESCE(reservation.source_scope,lot.source_scope,lot.stock_scope,magasin.stock_scope,'NEW') END::text AS stock_scope,
        allocation.emplacement_id::int AS emplacement_id,
        allocation.location_id::text AS location_id,
        allocation.stock_level_id::text AS stock_level_id,
        allocation.stock_batch_id::text AS stock_batch_id,
        allocation.reservation_id::text AS reservation_id,
        reservation.status AS reservation_status,
        reservation.commande_ligne_affaire_allocation_id::bigint AS reservation_commande_ligne_affaire_allocation_id,
        allocation.commande_ligne_affaire_allocation_id::bigint AS commande_ligne_affaire_allocation_id,
        -- A shared reservation can cover several BLs. Only its prepared part
        -- belongs to this allocation. Preserve strict checks for unprepared holds.
        reservation.qty_reserved::float8 AS reservation_quantity,
        (reservation.qty_prepared >= allocation.quantite
              AND reservation.qty_reserved-reservation.qty_consumed >= reservation.qty_prepared
              AND reservation.stock_batch_id=allocation.stock_batch_id
              AND reservation.commande_ligne_affaire_allocation_id=allocation.commande_ligne_affaire_allocation_id
        ) AS reservation_held,
        reservation.qty_consumed::float8 AS reservation_consumed,
        allocation.stock_movement_line_id::text AS stock_movement_line_id,
        allocation.quantite::float8 AS quantite,
        allocation.unite,
        level.qty_total::float8 AS qty_on_hand,
        level.qty_reserved::float8 AS qty_reserved,
        level.qty_depreciated::float8 AS qty_depreciated,
        reservation.qty_consumed::float8 AS consumed_before_departure,
        allocation.verified_by,
        allocation.verified_at::text AS verified_at,
        COALESCE(latest_pick.event_type = 'PICK_RESET', false) AS pick_reset,
        allocation.verification_snapshot,
        CASE WHEN latest_pick.event_type = 'PICK_CONFIRMED'
             THEN CASE WHEN latest_pick.source = 'RESERVATION_LOT' THEN allocation.verified_at::text
                       ELSE latest_pick.created_at::text END END AS pick_confirmed_at,
        COALESCE(latest_pick.event_type = 'PICK_CONFIRMED', false) AS pick_confirmed
      FROM public.bon_livraison_ligne_allocations allocation
      JOIN public.bon_livraison_ligne line
        ON line.id = allocation.bon_livraison_ligne_id
      LEFT JOIN public.lots lot ON lot.id = allocation.lot_id
      LEFT JOIN public.stock_levels level ON level.id = allocation.stock_level_id
      LEFT JOIN public.magasins magasin ON magasin.id = allocation.magasin_id
      LEFT JOIN public.stock_reservations reservation ON reservation.id = allocation.reservation_id
      LEFT JOIN LATERAL (
        SELECT event.event_type, event.created_at, event.new_values->>'source' AS source
        FROM public.bon_livraison_event_log event
        WHERE event.bon_livraison_id = line.bon_livraison_id
          AND event.event_type IN ('PICK_CONFIRMED', 'PICK_RESET')
          AND event.new_values->>'allocation_id' = allocation.id::text
        ORDER BY event.created_at DESC, event.id DESC
        LIMIT 1
      ) latest_pick ON TRUE
      WHERE line.bon_livraison_id = $1::uuid
      ORDER BY line.ordre, allocation.id
      ${forUpdate ? "FOR UPDATE OF allocation" : ""}
    `,
    [bonLivraisonId]
  )

  const pack = await client.query<ShipmentPreviewPack>(
    `
      SELECT
        id::text AS version_id,
        version,
        checksum_sha256,
        quality_release_state,
        quality_release_preview_sha256,
        quality_policy_sha256
      FROM public.bon_livraison_pack_versions
      WHERE bon_livraison_id = $1::uuid
        AND status = 'GENERATED'
      ORDER BY version DESC, created_at DESC, id DESC
      LIMIT 1
    `,
    [bonLivraisonId]
  )

  // A reservation-cart BL can aggregate several canonical orders, so its
  // nullable header command is not an authority for shipment eligibility.
  // With forUpdate, Finance/source rows and then the BL are already locked by
  // lockDeliveryPrepaymentSources; this is the transaction-local re-read used
  // by the shipping gate.
  const acknowledgementSources = await readDeliveryCustomerAcknowledgementSources(client, bonLivraisonId)

  return {
    header: row,
    lines: lines.rows,
    // The prepared share is already net of previous shipments on this hold.
    allocations: allocations.rows.map(allocation => {
      // An existing share is usable as-is. Re-entering the legacy preparation
      // route on a cart reverted to draft must check the original reservation.
      const recheckingCart = row.statut === "DRAFT" && row.reservation_cart
      const current = allocation.reservation_held && !recheckingCart
        ? { ...allocation, reservation_quantity: allocation.quantite, reservation_consumed: 0 }
        : allocation
      // Les BL du panier antérieurs au rattachement PICK_CONFIRMED ont la
      // preuve sur l'allocation. Une annulation explicite garde la priorité.
      if (row.reservation_cart && !current.pick_confirmed && !current.pick_reset && current.verified_by &&
          isVerifiedCartAllocation({ ...current, reservation_consumed: current.consumed_before_departure })) {
        return { ...current, pick_confirmed: true, pick_confirmed_at: current.verified_at }
      }
      return current
    }),
    document_pack: pack.rows[0] ?? null,
    acknowledgement_sources: acknowledgementSources,
    contract_boundary: await readDeliveryContractBoundary(client, bonLivraisonId),
    prepayment: await readDeliveryPrepaymentBoundary(client, bonLivraisonId),
  }
}

function buildGroups(rows: AllocationRow[]): AllocationGroup[] {
  const groups = new Map<string, AllocationGroup>()
  for (const row of rows) {
    if (
      !row.magasin_id ||
      !row.emplacement_id ||
      !row.location_id ||
      !row.stock_level_id
    ) {
      continue
    }
    const key = `${row.article_id}:${row.stock_level_id}:${row.stock_batch_id ?? "-"}:${row.stock_scope ?? "UNKNOWN"}`
    const current = groups.get(key) ?? {
      key,
      article_id: row.article_id,
      stock_level_id: row.stock_level_id,
      stock_batch_id: row.stock_batch_id,
      lot_id: row.lot_id,
      magasin_id: row.magasin_id,
      stock_scope: row.stock_scope,
      emplacement_id: row.emplacement_id,
      unite: row.unite,
      quantity: 0,
      own_reserved: 0,
      allocations: [],
    }
    current.quantity += row.quantite
    current.own_reserved += row.reservation_status === "ACTIVE"
      ? Number(row.reservation_quantity ?? 0)
      : 0
    current.allocations.push(row)
    groups.set(key, current)
  }
  return [...groups.values()].sort((left, right) => left.key.localeCompare(right.key))
}

function buildPreview(
  snapshot: ShipmentSnapshot,
  qualityRelease: DeliveryQualityRelease | null = null,
  enforceQuality = false,
  enforcePicking = false,
  enforceAcknowledgement = false,
  reservationPolicy: PreparationReservationPolicy = "EXACT"
): BonLivraisonShipmentPreview {
  const blockers: ShipmentPreviewBlocker[] = []
  if (snapshot.contract_boundary.blocker) blockers.push(snapshot.contract_boundary.blocker)
  blockers.push(...snapshot.prepayment.blockers, ...(snapshot.final_shipment_blockers ?? []))
  const byLine = new Map<string, AllocationRow[]>()
  for (const allocation of snapshot.allocations) {
    const rows = byLine.get(allocation.bon_livraison_ligne_id) ?? []
    rows.push(allocation)
    byLine.set(allocation.bon_livraison_ligne_id, rows)
  }

  if (snapshot.header.statut !== "READY") {
    blockers.push({
      code: "SHIPMENT_NOT_READY",
      message: "Le bon de livraison doit être au statut READY avant expédition.",
    })
  }
  if (enforceAcknowledgement && hasMissingCustomerAcknowledgement(snapshot.acknowledgement_sources)) {
    blockers.push(customerAcknowledgementBlocker)
  }
  if (!snapshot.lines.length) {
    blockers.push({ code: "LINES_REQUIRED", message: "Le bon de livraison ne contient aucune ligne." })
  }
  if (!snapshot.document_pack) {
    blockers.push({
      code: "DOCUMENT_PACK_REQUIRED",
      message: "Un pack documentaire figé doit être généré avant l’expédition.",
    })
  }
  if (enforceQuality) {
    if (!qualityRelease || (qualityRelease.state !== "READY" && qualityRelease.state !== "DEROGATED")) {
      const qualityReasons = qualityRelease?.reasons ?? []
      if (qualityReasons.length) {
        for (const reason of qualityReasons) {
          blockers.push({ code: reason.code, message: reason.message })
        }
      } else {
        blockers.push({
          code: "QUALITY_RELEASE_UNKNOWN",
          message: "La décision Qualité canonique est indisponible.",
        })
      }
    }
    if (
      snapshot.document_pack &&
      (!qualityRelease ||
        !snapshot.document_pack.quality_release_preview_sha256 ||
        snapshot.document_pack.quality_release_preview_sha256 !== qualityRelease.preview_sha256 ||
        snapshot.document_pack.quality_release_state !== qualityRelease.state ||
        snapshot.document_pack.quality_policy_sha256 !== (qualityRelease.policy?.rules_sha256 ?? null))
    ) {
      blockers.push({
        code: "DOCUMENT_PACK_QUALITY_STALE",
        message: "Le pack documentaire ne correspond plus à l'état Qualité courant et doit être régénéré.",
      })
    }
  }

  for (const line of snapshot.lines) {
    const allocations = byLine.get(line.id) ?? []
    if (!allocations.length) {
      blockers.push({
        code: "ALLOCATIONS_REQUIRED",
        message: `La ligne ${line.ordre} ne possède aucune allocation.`,
        line_id: line.id,
      })
      continue
    }
    const allocated = allocations.reduce((sum, allocation) => sum + allocation.quantite, 0)
    if (!deliveryQuantitiesMatch(line.quantite, allocated)) {
      blockers.push({
        code: "ALLOCATION_QUANTITY_MISMATCH",
        message: `La ligne ${line.ordre} doit être allouée exactement à hauteur de ${line.quantite}.`,
        line_id: line.id,
      })
    }
  }

  const previewAllocations: ShipmentPreviewAllocation[] = []
  for (const allocation of snapshot.allocations) {
    if (
      !allocation.magasin_id ||
      !allocation.emplacement_id ||
      !allocation.location_id ||
      !allocation.stock_level_id
    ) {
      blockers.push({
        code: "ALLOCATION_SOURCE_REQUIRED",
        message: "Une allocation ne possède pas de source magasin/emplacement complète.",
        allocation_id: allocation.id,
        line_id: allocation.bon_livraison_ligne_id,
      })
      continue
    }
    if (allocation.lot_id && allocation.lot_article_id !== allocation.article_id) {
      blockers.push({
        code: "LOT_ARTICLE_MISMATCH",
        message: "Le lot alloué ne correspond pas à l’article.",
        allocation_id: allocation.id,
      })
    }
    if (!deliveryLotIsConsumable(allocation.lot_id, allocation.lot_status)) {
      blockers.push({
        code: "LOT_NOT_RELEASED",
        message: `Le lot alloué n’est pas libéré (${allocation.lot_status ?? "statut inconnu"}).`,
        allocation_id: allocation.id,
      })
    }
    if (allocation.lot_id && !allocation.stock_batch_id) {
      blockers.push({
        code: "STOCK_BATCH_MISSING",
        message: "Le lot ne possède pas de batch de stock sur l’emplacement alloué.",
        allocation_id: allocation.id,
      })
    }
    if (!allocation.reservation_id || allocation.reservation_status !== "ACTIVE") {
      blockers.push({
        code: "ACTIVE_RESERVATION_REQUIRED",
        message: "L’allocation doit être couverte par une réservation active.",
        allocation_id: allocation.id,
      })
    }
    if (
      allocation.reservation_quantity !== null &&
      (reservationPolicy === "PARTIAL_CART"
        ? allocation.reservation_quantity + EPSILON < allocation.quantite
        : Math.abs(allocation.reservation_quantity - allocation.quantite) > EPSILON)
    ) {
      blockers.push({
        code: "RESERVATION_QUANTITY_MISMATCH",
        message: reservationPolicy === "PARTIAL_CART"
          ? "Le restant de la réservation ne couvre pas la quantité allouée."
          : "La réservation ne couvre pas exactement la quantité allouée.",
        allocation_id: allocation.id,
      })
    }
    if (allocation.stock_movement_line_id) {
      blockers.push({
        code: "ALLOCATION_ALREADY_SHIPPED",
        message: "L’allocation est déjà liée à une sortie de stock.",
        allocation_id: allocation.id,
      })
    }
    if (enforcePicking && snapshot.header.reservation_cart && snapshot.header.statut === "READY"
      && !isVerifiedCartAllocation({ ...allocation, reservation_consumed: allocation.consumed_before_departure })) {
      blockers.push({
        code: "LOT_VERIFICATION_REQUIRED",
        message: "Vérifiez le lot et la quantité de ce départ avant expédition.",
        allocation_id: allocation.id,
        line_id: allocation.bon_livraison_ligne_id,
      })
    }
    if (enforcePicking && !allocation.pick_confirmed) {
      blockers.push({
        code: "PREPARATION_CONFIRMATION_REQUIRED",
        message: "Le prélèvement physique de cette allocation doit être validé avant expédition.",
        allocation_id: allocation.id,
        line_id: allocation.bon_livraison_ligne_id,
      })
    }

    const available = deliveryQuantityAvailable({
      qty_on_hand: Number(allocation.qty_on_hand ?? 0),
      qty_reserved: Number(allocation.qty_reserved ?? 0),
      qty_depreciated: Number(allocation.qty_depreciated ?? 0),
      own_reservation:
        allocation.reservation_status === "ACTIVE"
          ? Number(allocation.reservation_quantity ?? 0)
          : 0,
    })
    if (available + EPSILON < allocation.quantite) {
      blockers.push({
        code: "INSUFFICIENT_STOCK",
        message: "Le disponible, réservation de ce BL incluse, est insuffisant.",
        allocation_id: allocation.id,
      })
    }

    previewAllocations.push({
      allocation_id: allocation.id,
      line_id: allocation.bon_livraison_ligne_id,
      line_order: allocation.line_order,
      article_id: allocation.article_id,
      lot_id: allocation.lot_id,
      magasin_id: allocation.magasin_id,
      emplacement_id: allocation.emplacement_id,
      location_id: allocation.location_id,
      stock_level_id: allocation.stock_level_id,
      stock_batch_id: allocation.stock_batch_id,
      reservation_id: allocation.reservation_id,
      quantity: allocation.quantite,
      unit: allocation.unite,
      quantity_available: Math.max(available, 0),
    })
  }

  const hashPayload = {
    bon_livraison_id: snapshot.header.id,
    status: snapshot.header.statut,
    row_version: snapshot.header.row_version,
    allocations: previewAllocations.map((allocation) => ({
      allocation_id: allocation.allocation_id,
      article_id: allocation.article_id,
      lot_id: allocation.lot_id,
      stock_level_id: allocation.stock_level_id,
      stock_batch_id: allocation.stock_batch_id,
      reservation_id: allocation.reservation_id,
      quantity: allocation.quantity,
      quantity_available: allocation.quantity_available,
      pick_confirmed: snapshot.allocations.find(
        (row) => row.id === allocation.allocation_id
      )?.pick_confirmed ?? false,
    })),
    blockers: blockers.map((blocker) => blocker.code).sort(),
    contract_group_key: snapshot.contract_boundary.groupKey,
    prepayment: snapshot.prepayment,
    document_pack: snapshot.document_pack,
    quality_release: qualityRelease
      ? { state: qualityRelease.state, preview_sha256: qualityRelease.preview_sha256 }
      : null,
  }

  const reliquats = snapshot.lines.map((line) => ({
    line_id: line.id,
    commande_ligne_id: line.commande_ligne_id,
    quantity_ordered: line.quantite_commandee,
    quantity_already_shipped: line.quantite_expediee,
    quantity_remaining_before_shipment: line.quantite_restante,
    quantity_in_shipment: line.quantite,
    quantity_remaining_after_shipment:
      line.quantite_restante === null
        ? null
        : Math.max(line.quantite_restante - line.quantite, 0),
  }))
  const simulatedMovements = buildGroups(snapshot.allocations).map((group) => ({
    movement_type: "OUT" as const,
    article_id: group.article_id,
    lot_id: group.lot_id,
    magasin_id: group.magasin_id,
    emplacement_id: group.emplacement_id,
    stock_level_id: group.stock_level_id,
    stock_batch_id: group.stock_batch_id,
    quantity: group.quantity,
    unit: group.unite,
  }))

  return {
    bon_livraison_id: snapshot.header.id,
    numero: snapshot.header.numero,
    status: snapshot.header.statut,
    row_version: snapshot.header.row_version,
    preview_hash: hashStockCommand("DELIVERY_SHIPMENT_PREVIEW", hashPayload),
    can_ship: blockers.length === 0,
    blockers,
    allocations: previewAllocations,
    reliquats,
    simulated_movements: simulatedMovements,
    document_pack: snapshot.document_pack,
    quality_release: qualityRelease,
    prepayment: snapshot.prepayment,
    totals: {
      lines: snapshot.lines.length,
      allocations: snapshot.allocations.length,
      quantity: snapshot.lines.reduce((sum, line) => sum + line.quantite, 0),
    },
  }
}

async function insertLivraisonEvent(
  client: Queryable,
  args: {
    bon_livraison_id: string
    event_type: string
    user_id: number
    old_values?: unknown
    new_values?: unknown
  }
) {
  const inserted = await client.query<{ id: string; created_at: string }>(
    `
      INSERT INTO public.bon_livraison_event_log (
        bon_livraison_id, event_type, old_values, new_values, user_id
      )
      VALUES ($1::uuid,$2,$3::jsonb,$4::jsonb,$5)
      RETURNING id::text AS id, created_at::text AS created_at
    `,
    [
      args.bon_livraison_id,
      args.event_type,
      args.old_values === undefined ? null : JSON.stringify(args.old_values),
      args.new_values === undefined ? null : JSON.stringify(args.new_values),
      args.user_id,
    ]
  )
  const event = inserted.rows[0]
  if (!event) throw new Error("Failed to persist livraison event")
  await enqueueEntityChanged(client, {
    entityType: "BON_LIVRAISON",
    entityId: args.bon_livraison_id,
    action: args.event_type.includes("STATUS") || args.event_type.includes("PREPARATION") || args.event_type.includes("SHIPMENT")
      ? "status_changed"
      : "updated",
    module: "livraisons",
    at: event.created_at,
    invalidateKeys: ["livraisons:list", `livraisons:detail:${args.bon_livraison_id}`],
  }, { deduplicationKey: `livraison-event:${event.id}` })
}

async function insertMovementEvent(
  client: Queryable,
  args: {
    movement_id: string
    event_type: "CREATED" | "POSTED"
    old_values: unknown
    new_values: unknown
    user_id: number
    correlation_id: string
  }
) {
  await client.query(
    `
      INSERT INTO public.stock_movement_event_log (
        stock_movement_id, event_type, old_values, new_values, user_id, correlation_id
      )
      VALUES ($1::uuid,$2,$3::jsonb,$4::jsonb,$5,$6::uuid)
    `,
    [
      args.movement_id,
      args.event_type,
      JSON.stringify(args.old_values),
      JSON.stringify(args.new_values),
      args.user_id,
      args.correlation_id,
    ]
  )
}

async function reserveMovementNumber(client: Queryable): Promise<string> {
  const result = await client.query<{ value: string }>(
    `SELECT nextval('public.stock_movement_no_seq')::text AS value`
  )
  const numeric = Number(result.rows[0]?.value)
  if (!Number.isFinite(numeric)) throw new Error("Failed to reserve stock movement number")
  return `SM-${String(numeric).padStart(8, "0")}`
}

function adjustedForOwnReservation(
  state: LockedStockState,
  ownReserved: number
): LockedStockState {
  return {
    ...state,
    qty_reserved: Math.max(state.qty_reserved - ownReserved, 0),
  }
}

export async function readShipmentPolicy(client: Queryable, bonLivraisonId: string, forUpdate = false) {
  const snapshot = await loadShipmentSnapshot(client, bonLivraisonId, forUpdate)
  if (!snapshot) return null
  const qualityRelease = await repoGetDeliveryQualityRelease(bonLivraisonId, client)
  if (snapshot.header.statut === "READY" && !hasMissingCustomerAcknowledgement(snapshot.acknowledgement_sources))
    snapshot.final_shipment_blockers = await readFinalShipmentBlockers(client,bonLivraisonId)
  const preview = buildPreview(snapshot, qualityRelease, true, true, true)
  return { snapshot, qualityRelease, preview }
}

export async function assertPlanShipment(tx:PoolClient,id:string){
  await tx.query(`SELECT a.id FROM public.plan_agreements a JOIN public.plan_reservations u ON u.agreement_id=a.id
    JOIN public.bon_livraison_ligne_allocations x ON x.reservation_id=u.reservation_id
    JOIN public.bon_livraison_ligne l ON l.id=x.bon_livraison_ligne_id WHERE l.bon_livraison_id=$1 ORDER BY a.id FOR SHARE OF a`,[id])
  const blocked=await tx.query(`SELECT 1 FROM public.bon_livraison_ligne l
    JOIN public.bon_livraison b ON b.id=l.bon_livraison_id
    JOIN public.bon_livraison_ligne_allocations x ON x.bon_livraison_ligne_id=l.id
    LEFT JOIN public.stock_reservations sr ON sr.id=x.reservation_id
    LEFT JOIN public.commande_ligne cl ON cl.id=COALESCE(l.commande_ligne_id,sr.commande_ligne_id)
    LEFT JOIN public.lots lot ON lot.id=x.lot_id
    LEFT JOIN public.plan_reservations u ON u.reservation_id=x.reservation_id
    LEFT JOIN public.plan_agreements a ON a.id=u.agreement_id
    WHERE b.id=$1 AND (
      (u.reservation_id IS NOT NULL AND (a.revoked_at IS NOT NULL OR a.client_id<>b.client_id
        OR u.order_id IS DISTINCT FROM cl.commande_id OR u.lot_id IS DISTINCT FROM x.lot_id
        OR NOT EXISTS(SELECT 1 FROM public.v_technical_stock_compatibility_832 c WHERE c.stock_version_id=a.target_id AND c.target_version_id=cl.piece_technique_version_id)))
      OR EXISTS(SELECT 1 FROM public.plan_reviews r JOIN public.piece_technique_versions t ON t.id=r.target_id
        WHERE t.statut IN ('APPLICABLE','OBSOLETE') AND r.decisions->'lines'->>cl.id::text='hold' AND NOT EXISTS(SELECT 1 FROM public.plan_reviews later JOIN public.piece_technique_versions v ON v.id=later.target_id WHERE later.decisions->'lines' ? cl.id::text AND v.statut IN ('APPLICABLE','OBSOLETE') AND v.created_at>t.created_at))
      OR (u.reservation_id IS NULL AND EXISTS(SELECT 1 FROM public.piece_technique_versions t
        WHERE t.piece_technique_id=COALESCE(cl.piece_technique_id,(SELECT piece_technique_id FROM public.articles WHERE id=x.article_id))
        AND t.statut IN ('APPLICABLE','OBSOLETE') AND t.client_plan_import)
        AND NOT EXISTS(SELECT 1 FROM public.v_technical_stock_compatibility_832 c
          WHERE c.stock_version_id=lot.piece_technique_version_id AND c.target_version_id=cl.piece_technique_version_id))
    ) LIMIT 1`,[id])
  if(blocked.rowCount)throw new HttpError(409,"CLIENT_PLAN_BLOCKED","Indice non autorisé ou commande en attente. Reprenez le contrôle de stock.")
}

export async function assertShipmentLots(
  client: PoolClient,
  policy: NonNullable<Awaited<ReturnType<typeof readShipmentPolicy>>>
): Promise<void> {
  const { snapshot, qualityRelease } = policy
  const groups = buildGroups(snapshot.allocations)
  // The signed delivery-release aggregate is the shipping policy gate. Every
  // allocation is already backed by an ACTIVE reservation, so the per-lot
  // gate validates current Quality state without spending that entitlement a
  // second time.
  for (const group of groups) {
    const historicalOldGroup = isStrictHistoricalOldDeliveryGroup(
      group.allocations.map((allocation) => allocation.id),
      qualityRelease
    )
    if (group.lot_id && !historicalOldGroup) {
      await assertOperationalLotQualityEligibility({
        client,
        lotId: group.lot_id,
        qty: 0,
        unit: group.unite,
        purpose: "RESERVE",
      })
    }
  }
}

export async function repoGetLivraisonShipmentPreview(
  bonLivraisonId: string
): Promise<BonLivraisonShipmentPreview | null> {
  return withDeliveryReadSnapshot(async tx => (await readShipmentPolicy(tx, bonLivraisonId))?.preview ?? null)
}

export async function prepareLivraisonInTransaction(
  client: PoolClient,
  bonLivraisonId: string,
  userId: number,
  reservationPolicy: PreparationReservationPolicy = "EXACT"
): Promise<void> {
  const snapshot = await loadShipmentSnapshot(client, bonLivraisonId, true)
  if (!snapshot) throw new HttpError(404, "BON_LIVRAISON_NOT_FOUND", "Bon de livraison not found")
  if (snapshot.contract_boundary.blocker) {
    const { code, message } = snapshot.contract_boundary.blocker
    throw new HttpError(409, code, message)
  }
  if (snapshot.header.statut === "READY") return
  if (snapshot.header.statut !== "DRAFT") {
    throw new HttpError(409, "INVALID_TRANSITION", "Only a DRAFT delivery can be prepared")
  }

  if (reservationPolicy === "EXACT") {
    const ordered = snapshot.allocations.filter(item => !item.reservation_id && item.stock_batch_id)
      .sort((a,b) => Number(a.commande_ligne_affaire_allocation_id) - Number(b.commande_ligne_affaire_allocation_id)
        || String(a.stock_batch_id).localeCompare(String(b.stock_batch_id)))
    for (const item of ordered) {
      const match = await matchManualOrderReservation(client, {
        source: item.commande_ligne_affaire_allocation_id, batch: item.stock_batch_id,
        article: item.article_id, location: item.location_id, lot: item.lot_id, quantity: item.quantite,
      }, { allocationId: item.id, userId })
      if (match) Object.assign(item, {
        reservation_id: match, reservation_status: "ACTIVE", reservation_quantity: item.quantite,
        reservation_consumed: 0, reservation_commande_ligne_affaire_allocation_id: item.commande_ligne_affaire_allocation_id,
      })
    }
  }

  const draftPreview = buildPreview({
    ...snapshot,
    header: { ...snapshot.header, statut: "READY" },
    allocations: snapshot.allocations.map((allocation) => ({
      ...allocation,
      reservation_id: allocation.reservation_id ?? crypto.randomUUID(),
      reservation_status: allocation.reservation_id
        ? allocation.reservation_status
        : "ACTIVE",
      // Only the cart has already locked/verified the remaining reservation
      // and held qty_prepared. Legacy shipping still requires an exact match.
      reservation_quantity: allocation.reservation_id
        ? reservationPolicy === "PARTIAL_CART"
          ? Math.max(Number(allocation.reservation_quantity ?? 0) - Number(allocation.reservation_consumed ?? 0), 0)
          : allocation.reservation_quantity
        : allocation.quantite,
    })),
  }, null, false, false, false, reservationPolicy)
  const relevantBlockers = draftPreview.blockers.filter(
    (blocker) =>
      blocker.code !== "ACTIVE_RESERVATION_REQUIRED" &&
      blocker.code !== "DOCUMENT_PACK_REQUIRED"
  )
  if (relevantBlockers.length) {
    throw new HttpError(
      409,
      "DELIVERY_PREPARATION_BLOCKED",
      "La préparation est bloquée par des allocations incomplètes ou non disponibles.",
      { blockers: relevantBlockers }
    )
  }

  const reservationSourceConflict = snapshot.allocations.find((allocation) =>
    allocation.reservation_id !== null
    && allocation.commande_ligne_affaire_allocation_id !== null
    && allocation.reservation_commande_ligne_affaire_allocation_id !== null
    && allocation.commande_ligne_affaire_allocation_id !== allocation.reservation_commande_ligne_affaire_allocation_id
  )
  if (reservationSourceConflict) {
    throw new HttpError(
      409,
      "DELIVERY_RESERVATION_SOURCE_MISMATCH",
      "La réservation existante ne correspond pas à la provenance canonique de cette allocation."
    )
  }

  const allocationsToReserve = snapshot.allocations.filter(
    (allocation) =>
      !allocation.reservation_id || allocation.reservation_status !== "ACTIVE"
  )
  const groups = buildGroups(allocationsToReserve)
  const targets: StockLockTarget[] = groups.map((group) => ({
    stock_level_id: group.stock_level_id,
    stock_batch_id: group.stock_batch_id,
  }))
  // Keep a single global lock order across all reservation writers: Quality
  // entitlement first, then stock state. This prevents a delivery preparation
  // racing a generic reservation from deadlocking on opposite lock order.
  for (const group of groups) {
    // Les allocations OLD sont des reprises historiques : elles restent
    // réservées et auditées, sans exiger un contrôle Qualité CERP inexistant.
    // Toute allocation NEW (ou de portée inconnue) reste fail-closed.
    if (group.stock_scope !== "OLD" && group.lot_id) {
      await assertOperationalLotQualityEligibility({
        client,
        lotId: group.lot_id,
          stockBatchId: group.stock_batch_id,
        qty: group.quantity,
        unit: group.unite,
        purpose: "RESERVE",
      })
    }
  }
  const states = await lockStockStates(client, targets)
  for (const group of groups) {
    const state = states.get(stockTargetKey(group))
    if (!state) throw new Error("Locked stock state missing during delivery preparation")
    assertStockConsumptionAllowed(state, { movement_type: "RESERVE", qty: group.quantity })
  }

  const correlationId = crypto.randomUUID()
  for (const group of groups) {
    await client.query(
      `
        UPDATE public.stock_levels
        SET qty_reserved = qty_reserved + $2,
            updated_at = now(),
            updated_by = $3
        WHERE id = $1::uuid
      `,
      [group.stock_level_id, group.quantity, userId]
    )
    if (group.stock_batch_id) {
      await client.query(
        `UPDATE public.stock_batches SET qty_reserved = qty_reserved + $2 WHERE id = $1::uuid`,
        [group.stock_batch_id, group.quantity]
      )
    }

    for (const allocation of group.allocations) {
      const reservation = await client.query<{ id: string }>(
        `
          INSERT INTO public.stock_reservations (
            article_id,
            location_id,
            lot_id,
            stock_batch_id,
            qty_reserved,
            source_type,
            source_id,
            commande_ligne_id,
            bon_livraison_ligne_id,
            commande_ligne_affaire_allocation_id,
            livraison_affaire_id,
            affaire_id,
            status,
            reason,
            correlation_id,
            created_by,
            updated_by
          )
          SELECT
            $1::uuid,
            $2::uuid,
            $3::uuid,
            $4::uuid,
            $5,
            'BON_LIVRAISON_LIGNE',
            line.id::text,
            line.commande_ligne_id,
            line.id,
            allocation.commande_ligne_affaire_allocation_id,
            source.livraison_affaire_id,
            COALESCE(source.livraison_affaire_id, delivery.affaire_id),
            'ACTIVE',
            'Préparation du bon de livraison ' || delivery.numero,
            $7::uuid,
            $8,
            $8
          FROM public.bon_livraison_ligne line
          JOIN public.bon_livraison delivery ON delivery.id = line.bon_livraison_id
          JOIN public.bon_livraison_ligne_allocations allocation
            ON allocation.id = $10::uuid
           AND allocation.bon_livraison_ligne_id = line.id
          LEFT JOIN public.commande_ligne_affaire_allocation source
            ON source.id = allocation.commande_ligne_affaire_allocation_id
          WHERE line.id = $6::uuid
            AND delivery.id = $9::uuid
          ON CONFLICT (commande_ligne_affaire_allocation_id, stock_batch_id)
            WHERE status = 'ACTIVE' AND commande_ligne_affaire_allocation_id IS NOT NULL AND stock_batch_id IS NOT NULL
            DO NOTHING
          RETURNING id::text AS id
        `,
        [
          allocation.article_id,
          allocation.location_id,
          allocation.lot_id,
          allocation.stock_batch_id,
          allocation.quantite,
          allocation.bon_livraison_ligne_id,
          correlationId,
          userId,
          bonLivraisonId,
          allocation.id,
        ]
      )
      const reservationId = reservation.rows[0]?.id
      if (!reservationId) throw new HttpError(409, "DELIVERY_STOCK_ALREADY_RESERVED", "La réservation a changé. Actualisez le BL et vérifiez les affaires à livrer.")
      await client.query(
        `
          UPDATE public.bon_livraison_ligne_allocations
          SET reservation_id = $2::uuid,
              updated_at = now(),
              updated_by = $3
          WHERE id = $1::uuid
        `,
        [allocation.id, reservationId, userId]
      )
    }
  }

  const duplicateReservationBinding = await client.query<{ reservation_id: string }>(
    `
      SELECT reservation.id::text AS reservation_id
      FROM public.stock_reservations reservation
      JOIN public.bon_livraison_ligne_allocations allocation
        ON allocation.reservation_id = reservation.id
      JOIN public.bon_livraison_ligne line
        ON line.id = allocation.bon_livraison_ligne_id
      WHERE line.bon_livraison_id = $1::uuid
        AND reservation.status = 'ACTIVE'
      GROUP BY reservation.id
      HAVING COUNT(*) > 1
      LIMIT 1
    `,
    [bonLivraisonId]
  )
  if (duplicateReservationBinding.rows[0]) {
    throw new HttpError(
      409,
      "DELIVERY_RESERVATION_BINDING_AMBIGUOUS",
      "Une réservation active est rattachée à plusieurs allocations du bon de livraison."
    )
  }

  await client.query(
    `
      UPDATE public.stock_reservations reservation
      SET source_type = 'BON_LIVRAISON_LIGNE',
          source_id = allocation.bon_livraison_ligne_id::text,
          commande_ligne_id = line.commande_ligne_id,
          bon_livraison_ligne_id = allocation.bon_livraison_ligne_id,
          commande_ligne_affaire_allocation_id = COALESCE(
            allocation.commande_ligne_affaire_allocation_id,
            reservation.commande_ligne_affaire_allocation_id
          ),
          livraison_affaire_id = COALESCE(
            source.livraison_affaire_id,
            reservation.livraison_affaire_id,
            delivery.affaire_id
          ),
          affaire_id = COALESCE(source.livraison_affaire_id, reservation.affaire_id, delivery.affaire_id),
          reason = 'Préparation du bon de livraison ' || delivery.numero,
          correlation_id = COALESCE(reservation.correlation_id, $2::uuid),
          updated_at = now(),
          updated_by = $3
      FROM public.bon_livraison_ligne_allocations allocation
      JOIN public.bon_livraison_ligne line
        ON line.id = allocation.bon_livraison_ligne_id
      JOIN public.bon_livraison delivery
        ON delivery.id = line.bon_livraison_id
      LEFT JOIN public.commande_ligne_affaire_allocation source
        ON source.id = allocation.commande_ligne_affaire_allocation_id
      WHERE delivery.id = $1::uuid
        AND allocation.reservation_id = reservation.id
        AND reservation.status = 'ACTIVE'
    `,
    [bonLivraisonId, correlationId, userId]
  )

  await client.query(
    `
      UPDATE public.bon_livraison
      SET statut = 'READY',
          updated_at = now(),
          updated_by = $2
      WHERE id = $1::uuid
    `,
    [bonLivraisonId, userId]
  )
  await insertLivraisonEvent(client, {
    bon_livraison_id: bonLivraisonId,
    event_type: "PREPARATION_READY",
    user_id: userId,
    old_values: { statut: "DRAFT" },
    new_values: {
      statut: "READY",
      reservations_count: snapshot.allocations.length,
      reservations_reused: snapshot.allocations.length - allocationsToReserve.length,
      old_quality_bypass_allocations: allocationsToReserve.filter((allocation) => allocation.stock_scope === "OLD").length,
      correlation_id: correlationId,
    },
  })
}

export async function releaseLivraisonReservationsInTransaction(
  client: PoolClient,
  bonLivraisonId: string,
  userId: number,
  reason: string
): Promise<void> {
  const reservations = await client.query<{
    id: string
    stock_level_id: string
    stock_batch_id: string | null
    qty_to_release: number
    partial_order: boolean
  }>(
    `
      WITH target_reservation_ids AS (
        SELECT reservation.id
        FROM public.stock_reservations reservation
        JOIN public.bon_livraison_ligne line
          ON line.id = reservation.bon_livraison_ligne_id
        WHERE line.bon_livraison_id = $1::uuid
          AND reservation.status = 'ACTIVE'

        UNION

        SELECT reservation.id
        FROM public.bon_livraison_ligne_allocations allocation
        JOIN public.bon_livraison_ligne line
          ON line.id = allocation.bon_livraison_ligne_id
        JOIN public.stock_reservations reservation
          ON reservation.id = allocation.reservation_id
        WHERE line.bon_livraison_id = $1::uuid
          AND reservation.status = 'ACTIVE'
      )
      SELECT
        reservation.id::text AS id,
        level.id::text AS stock_level_id,
        reservation.stock_batch_id::text AS stock_batch_id,
        (reservation.qty_reserved - reservation.qty_consumed)::float8 AS qty_to_release,
        reservation.commande_ligne_affaire_allocation_id IS NOT NULL AND COALESCE((
          SELECT SUM(a.quantite-a.qty_consumed)>0
             AND SUM(a.quantite-a.qty_consumed)<reservation.qty_reserved-reservation.qty_consumed
          FROM public.bon_livraison_ligne_allocations a
          JOIN public.bon_livraison_ligne l ON l.id=a.bon_livraison_ligne_id
          WHERE a.reservation_id=reservation.id AND l.bon_livraison_id=$1::uuid
        ), false) AS partial_order
      FROM target_reservation_ids target
      JOIN public.stock_reservations reservation ON reservation.id = target.id
      JOIN public.stock_levels level
        ON level.article_id = reservation.article_id
       AND level.location_id = reservation.location_id
      WHERE reservation.status = 'ACTIVE'
      ORDER BY level.id, reservation.stock_batch_id, reservation.id
      FOR UPDATE OF reservation
    `,
    [bonLivraisonId]
  )
  const reservationsById = new Map<string, (typeof reservations.rows)[number]>()
  for (const reservation of reservations.rows) {
    const existing = reservationsById.get(reservation.id)
    if (existing) {
      if (
        existing.stock_level_id !== reservation.stock_level_id ||
        existing.stock_batch_id !== reservation.stock_batch_id ||
        existing.qty_to_release !== reservation.qty_to_release
      ) {
        throw new Error("Conflicting stock targets for delivery reservation")
      }
      continue
    }
    reservationsById.set(reservation.id, reservation)
  }
  const allReservations = [...reservationsById.values()]
  if (!allReservations.length) return

  // A previous partial shipment is already a physical OUT. Only the remaining
  // commitment can be released. Keep the original reserved/consumed history.
  if (allReservations.some(row => !Number.isFinite(row.qty_to_release) || row.qty_to_release <= 0)) {
    throw new HttpError(409, "DELIVERY_RESERVATION_COUNTER_INVALID", "Le restant réservé est incohérent. Vérifiez la réservation avant d'annuler.");
  }
  // Receipt/quality writers can already own the lot and affair allocation.
  // Do not wait while holding a reservation: return a retryable conflict rather
  // than introducing an allocation/stock lock cycle.
  try {
    await client.query(`SELECT lot.id FROM public.lots lot
      JOIN public.stock_reservations reservation ON reservation.lot_id=lot.id
      WHERE reservation.id=ANY($1::uuid[]) ORDER BY lot.id FOR SHARE OF lot NOWAIT`,
      [allReservations.map(row => row.id)]);
    await client.query(`SELECT allocation.id FROM public.commande_ligne_affaire_allocation allocation
      JOIN public.stock_reservations reservation ON reservation.commande_ligne_affaire_allocation_id=allocation.id
      WHERE reservation.id=ANY($1::uuid[]) ORDER BY allocation.id FOR UPDATE OF allocation NOWAIT`,
      [allReservations.map(row => row.id)]);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '55P03') {
      throw new HttpError(409, "DELIVERY_RESERVATION_BUSY", "Ce lot ou cette affaire est utilisé par une autre opération. Actualisez avant d'annuler.");
    }
    throw error;
  }
  // Re-read after locking the reservations: concurrent cart preparation also
  // locks these rows, so another live BL cannot lose its stock commitment.
  const shared = await client.query<{ exists: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM public.bon_livraison_ligne_allocations allocation
      JOIN public.bon_livraison_ligne line ON line.id=allocation.bon_livraison_ligne_id
      JOIN public.bon_livraison delivery ON delivery.id=line.bon_livraison_id
      WHERE allocation.reservation_id=ANY($1::uuid[])
        AND line.bon_livraison_id<>$2::uuid
        AND delivery.statut NOT IN ('CANCELLED','SHIPPED','DELIVERED')
        AND allocation.quantite>allocation.qty_consumed) AS exists`,
    [allReservations.map(row => row.id), bonLivraisonId]
  );
  if (shared.rows[0]?.exists) {
    throw new HttpError(409, "DELIVERY_RESERVATION_SHARED", "Un autre BL utilise cette réservation. Terminez ou corrigez cette préparation avant de libérer le stock.");
  }

  // A partial BL holds only part of an order reservation. Cancelling the
  // document removes this preparation, not the order's stock commitment.
  // The reservation, lot and allocation have been locked and checked above.
  const partial = allReservations.filter(row => row.partial_order)
  if (partial.length) {
    const restored = await client.query(
      `
        WITH removed AS (
          SELECT a.reservation_id, SUM(a.quantite - a.qty_consumed) AS qty,
            jsonb_agg(a.verification_snapshot ORDER BY a.id) AS scans
          FROM public.bon_livraison_ligne_allocations a
          JOIN public.bon_livraison_ligne l ON l.id=a.bon_livraison_ligne_id
          WHERE a.reservation_id=ANY($1::uuid[]) AND l.bon_livraison_id=$2::uuid
          GROUP BY a.reservation_id
        ), restored AS (
          UPDATE public.stock_reservations r
             SET qty_prepared=0, source_type='COMMANDE_LIGNE', source_id=origin.commande_ligne_id::text,
                 bon_livraison_ligne_id=NULL, version=r.version+1, row_version=r.row_version+1,
                 reason=$4, updated_at=now(), updated_by=$3
            FROM removed, public.commande_ligne_affaire_allocation origin
           WHERE r.id=removed.reservation_id AND r.status='ACTIVE'
             AND origin.id=r.commande_ligne_affaire_allocation_id
             AND r.qty_prepared=removed.qty AND removed.qty>0
             AND removed.qty<r.qty_reserved-r.qty_consumed
           RETURNING r.id, removed.scans, removed.qty
        )
        INSERT INTO public.stock_reservation_corrections
          (reservation_id,actor_user_id,idempotency_key,request_hash,reason,old_snapshot,new_snapshot,created_at)
        SELECT id,$3,'cancel-bl:'||$2::uuid::text||':'||id::text,$5,$4,
               jsonb_build_object('delivery_id',$2::uuid,'verification_snapshots',scans,'qty_prepared',qty),
               jsonb_build_object('correction',true,'kind','PARTIAL_DELIVERY_CANCELLED',
                 'reservation_id',id,'delivery_id',$2::uuid,'qty_prepared',0,'verified_qty',0),
               clock_timestamp()
        FROM restored
      `,
      [partial.map(row=>row.id),bonLivraisonId,userId,reason,
        crypto.createHash('sha256').update(JSON.stringify([bonLivraisonId,userId,reason,partial.map(row=>row.id)])).digest('hex')]
    )
    if (restored.rowCount !== partial.length) {
      throw new HttpError(409, "PREPARATION_RELEASE_FAILED", "La préparation a changé. Actualisez le bon avant de l’annuler.")
    }
  }

  const targetReservations = allReservations.filter(row => !row.partial_order)
  if (!targetReservations.length) return

  const grouped = new Map<string, { level: string; batch: string | null; qty: number }>()
  for (const reservation of targetReservations) {
    const key = `${reservation.stock_level_id}:${reservation.stock_batch_id ?? "-"}`
    const current = grouped.get(key) ?? {
      level: reservation.stock_level_id,
      batch: reservation.stock_batch_id,
      qty: 0,
    }
    current.qty += reservation.qty_to_release
    grouped.set(key, current)
  }
  const groups = [...grouped.values()].sort((left, right) =>
    `${left.level}:${left.batch ?? "-"}`.localeCompare(`${right.level}:${right.batch ?? "-"}`)
  )
  const states = await lockStockStates(
    client,
    groups.map((group) => ({ stock_level_id: group.level, stock_batch_id: group.batch }))
  )
  for (const group of groups) {
    const state = states.get(stockTargetKey({ stock_level_id: group.level, stock_batch_id: group.batch }))
    if (!state) throw new Error("Locked stock state missing while releasing delivery")
    assertStockConsumptionAllowed(state, { movement_type: "UNRESERVE", qty: group.qty })
    await client.query(
      `
        UPDATE public.stock_levels
        SET qty_reserved = qty_reserved - $2,
            updated_at = now(),
            updated_by = $3
        WHERE id = $1::uuid
      `,
      [group.level, group.qty, userId]
    )
    if (group.batch) {
      await client.query(
        `UPDATE public.stock_batches SET qty_reserved = qty_reserved - $2 WHERE id = $1::uuid`,
        [group.batch, group.qty]
      )
    }
  }
  const released = await client.query(
    `
      UPDATE public.stock_reservations
      SET status = 'RELEASED',
          qty_prepared = 0,
          version = version + 1,
          reason = $2,
          released_at = now(),
          released_by = $3,
          row_version = row_version + 1,
          updated_at = now(),
          updated_by = $3
      WHERE id = ANY($1::uuid[])
        AND status = 'ACTIVE'
    `,
    [targetReservations.map((row) => row.id), reason, userId]
  )
  if ((released.rowCount ?? 0) !== targetReservations.length) {
    throw new Error("Active delivery reservation count changed while releasing stock")
  }

  // Refresh the affair projection from actual active commitments. Cancellation
  // never changes delivered quantity, the original AR, or the physical total.
  await client.query(`
    WITH affected AS (
      SELECT DISTINCT commande_ligne_affaire_allocation_id AS id
      FROM public.stock_reservations WHERE id=ANY($1::uuid[])
        AND commande_ligne_affaire_allocation_id IS NOT NULL
    ), totals AS (
      SELECT affected.id,COALESCE(sum(reservation.qty_reserved-reservation.qty_consumed),0) AS quantity
      FROM affected LEFT JOIN public.stock_reservations reservation
        ON reservation.commande_ligne_affaire_allocation_id=affected.id AND reservation.status='ACTIVE'
      GROUP BY affected.id
    )
    UPDATE public.commande_ligne_affaire_allocation allocation
    SET qty_reserved=totals.quantity,
        qty_from_stock=LEAST(allocation.qty_ordered,allocation.qty_delivered+totals.quantity),
        qty_to_produce=GREATEST(0,allocation.qty_ordered-allocation.qty_delivered-totals.quantity),
        qty_remaining=GREATEST(0,allocation.qty_ordered-allocation.qty_delivered),
        allocation_version=allocation_version+1,updated_at=now()
    FROM totals WHERE allocation.id=totals.id
  `, [targetReservations.map(row => row.id)]);
}

export async function repoShipLivraison(
  bonLivraisonId: string,
  body: LegacyShipLivraisonBodyDTO,
  userId: number,
  idempotencyKeyRaw: string
): Promise<BonLivraisonShipResult> {
  const client = await pool.connect()
  return withRealtimeOutboxTransaction(client, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
    const idempotencyKey = normalizeIdempotencyKey(idempotencyKeyRaw)
    const requestPayload = { bon_livraison_id: bonLivraisonId, ...body }
    const requestHash = hashStockCommand("DELIVERY_SHIP", requestPayload)
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`delivery:${userId}:${idempotencyKey}`]
    )
    const existing = await client.query<{
      request_hash: string
      result_payload: BonLivraisonShipResult
    }>(
      `
        SELECT request_hash, result_payload
        FROM public.bon_livraison_command_receipts
        WHERE actor_user_id = $1
          AND idempotency_key = $2
        LIMIT 1
      `,
      [userId, idempotencyKey]
    )
    const receipt = existing.rows[0] ?? null
    const receiptDecision = shipmentReceiptDecision(receipt?.request_hash ?? null, requestHash)
    if (receiptDecision === "CONFLICT") {
      throw new HttpError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "Cette Idempotency-Key a déjà été utilisée avec une autre confirmation."
      )
    }
    if (receiptDecision === "REPLAY" && receipt) {
      return { ...receipt.result_payload, idempotent_replay: true }
    }

    const policy = await readShipmentPolicy(client, bonLivraisonId, true)
    if (!policy) throw new HttpError(404, "BON_LIVRAISON_NOT_FOUND", "Bon de livraison not found")
    const { snapshot, preview, qualityRelease } = policy
    if (
      !shipmentConfirmationMatches({
        expectedVersion: body.expected_version,
        actualVersion: preview.row_version,
        expectedPreviewHash: body.preview_hash,
        actualPreviewHash: preview.preview_hash,
      })
    ) {
      if (body.expected_version !== preview.row_version) {
        throw new HttpError(
          409,
          "CONCURRENT_MODIFICATION",
          "Le bon de livraison a changé depuis l’aperçu."
        )
      }
      throw new HttpError(
        409,
        "SHIPMENT_PREVIEW_CHANGED",
        "Les allocations ou le stock ont changé depuis l’aperçu."
      )
    }
    if (!preview.can_ship) {
      throw new HttpError(409, "SHIPMENT_BLOCKED", "L’expédition est bloquée.", {
        blockers: preview.blockers,
      })
    }

    const groups = buildGroups(snapshot.allocations)
    await assertPlanShipment(client,bonLivraisonId)
    await assertShipmentLots(client, policy)
    const states = await lockStockStates(
      client,
      groups.map((group) => ({
        stock_level_id: group.stock_level_id,
        stock_batch_id: group.stock_batch_id,
      }))
    )
    for (const group of groups) {
      const state = states.get(stockTargetKey(group))
      if (!state) throw new Error("Locked stock state missing during shipment")
      assertStockConsumptionAllowed(adjustedForOwnReservation(state, group.own_reserved), {
        movement_type: "OUT",
        qty: group.quantity,
      })
    }

    const correlationId = crypto.randomUUID()
    const movementIds: string[] = []
    for (const group of groups) {
      const movementNumber = await reserveMovementNumber(client)
      const inserted = await client.query<{ id: string }>(
        `
          INSERT INTO public.stock_movements (
            movement_no,
            movement_type,
            status,
            article_id,
            stock_level_id,
            stock_batch_id,
            qty,
            currency,
            effective_at,
            source_document_type,
            source_document_id,
            reason_code,
            notes,
            idempotency_key,
            correlation_id,
            user_id,
            created_by,
            updated_by
          )
          VALUES (
            $1,
            'OUT'::public.movement_type,
            'DRAFT',
            $2::uuid,
            $3::uuid,
            $4::uuid,
            $5,
            'EUR',
            now(),
            'BON_LIVRAISON',
            $6,
            'BON_LIVRAISON_SHIPMENT',
            $7,
            $8,
            $9::uuid,
            $10,
            $10,
            $10
          )
          RETURNING id::text AS id
        `,
        [
          movementNumber,
          group.article_id,
          group.stock_level_id,
          group.stock_batch_id,
          group.quantity,
          bonLivraisonId,
          `Expédition BL ${snapshot.header.numero}`,
          `delivery:${bonLivraisonId}:${group.key}`,
          correlationId,
          userId,
        ]
      )
      const movementId = inserted.rows[0]?.id
      if (!movementId) throw new Error("Failed to create delivery stock movement")
      movementIds.push(movementId)
      await insertMovementEvent(client, {
        movement_id: movementId,
        event_type: "CREATED",
        old_values: null,
        new_values: {
          status: "DRAFT",
          movement_type: "OUT",
          source_document_type: "BON_LIVRAISON",
          source_document_id: bonLivraisonId,
        },
        user_id: userId,
        correlation_id: correlationId,
      })

      let lineNumber = 1
      for (const allocation of group.allocations) {
        const movementLine = await client.query<{ id: string }>(
          `
            INSERT INTO public.stock_movement_lines (
              movement_id,
              line_no,
              article_id,
              lot_id,
              qty,
              unite,
              src_magasin_id,
              src_emplacement_id,
              note,
              created_by,
              updated_by
            )
            VALUES ($1::uuid,$2,$3::uuid,$4::uuid,$5,$6,$7::uuid,$8::bigint,$9,$10,$10)
            RETURNING id::text AS id
          `,
          [
            movementId,
            lineNumber,
            allocation.article_id,
            allocation.lot_id,
            allocation.quantite,
            allocation.unite,
            allocation.magasin_id,
            allocation.emplacement_id,
            `BL ${snapshot.header.numero} — allocation ${allocation.id}`,
            userId,
          ]
        )
        const movementLineId = movementLine.rows[0]?.id
        if (!movementLineId) throw new Error("Failed to create delivery stock movement line")
        const allocationUpdated = await client.query(
          `
            UPDATE public.bon_livraison_ligne_allocations
            SET stock_movement_line_id = $2::uuid,
                qty_consumed = qty_consumed + $3,
                updated_at = now(),
                updated_by = $5
            WHERE id = $1::uuid
              AND stock_movement_line_id IS NULL
              AND qty_consumed + $3 <= quantite + $4
          `,
          [allocation.id, movementLineId, allocation.quantite, EPSILON, userId]
        )
        if ((allocationUpdated.rowCount ?? 0) !== 1) {
          throw new HttpError(409, "ALLOCATION_CONSUME_FAILED", "L’allocation du BL a changé avant sa consommation.")
        }
        lineNumber += 1
      }

      await client.query(
        `
          UPDATE public.stock_movements
          SET status = 'POSTED',
              posted_at = now(),
              posted_by = $2,
              updated_at = now(),
              updated_by = $2
          WHERE id = $1::uuid
            AND status = 'DRAFT'
        `,
        [movementId, userId]
      )
      await insertMovementEvent(client, {
        movement_id: movementId,
        event_type: "POSTED",
        old_values: { status: "DRAFT" },
        new_values: { status: "POSTED" },
        user_id: userId,
        correlation_id: correlationId,
      })

      const levelUpdated = await client.query<{ id: string }>(
        `
          UPDATE public.stock_levels
          SET qty_reserved = qty_reserved - $2,
              updated_at = now(),
              updated_by = $3
          WHERE id = $1::uuid
            AND qty_reserved + $4 >= $2
          RETURNING id::text AS id
        `,
        [group.stock_level_id, group.quantity, userId, EPSILON]
      )
      if ((levelUpdated.rowCount ?? 0) !== 1) {
        throw new HttpError(409, "RESERVATION_CONSUME_FAILED", "Le compteur de réservation du niveau a changé pendant l’expédition.")
      }
      if (group.stock_batch_id) {
        const batchUpdated = await client.query<{ id: string }>(
          `
            UPDATE public.stock_batches
            SET qty_reserved = qty_reserved - $2
            WHERE id = $1::uuid
              AND qty_reserved + $3 >= $2
            RETURNING id::text AS id
          `,
          [group.stock_batch_id, group.quantity, EPSILON]
        )
        if ((batchUpdated.rowCount ?? 0) !== 1) {
          throw new HttpError(409, "RESERVATION_CONSUME_FAILED", "Le compteur de réservation du lot a changé pendant l’expédition.")
        }
      }
      const consumedByReservation = new Map<string, { qty: number; canonicalAllocationId: number | null }>()
      for (const allocation of group.allocations) {
        if (!allocation.reservation_id) {
          throw new HttpError(409, "ACTIVE_RESERVATION_REQUIRED", "Chaque allocation expédiée doit conserver sa réservation active.")
        }
        const canonicalAllocationId = allocation.commande_ligne_affaire_allocation_id
          ?? allocation.reservation_commande_ligne_affaire_allocation_id
        const current = consumedByReservation.get(allocation.reservation_id)
        if (current && current.canonicalAllocationId !== canonicalAllocationId) {
          throw new HttpError(409, "DELIVERY_RESERVATION_SOURCE_MISMATCH", "La réservation ne peut pas alimenter deux allocations canoniques pendant la même expédition.")
        }
        consumedByReservation.set(allocation.reservation_id, {
          qty: (current?.qty ?? 0) + allocation.quantite,
          canonicalAllocationId,
        })
      }
      for (const [reservationId, consumption] of consumedByReservation) {
        const consumedQty = consumption.qty
        const reservationUpdated = await client.query<{ id: string }>(
          `
            UPDATE public.stock_reservations
            SET qty_consumed = qty_consumed + $2,
                qty_prepared = CASE WHEN qty_prepared = 0 THEN 0 ELSE qty_prepared - $2 END,
                status = CASE WHEN qty_consumed + $2 + $8 >= qty_reserved THEN 'CONSUMED' ELSE 'ACTIVE' END,
                reason = 'Consommée par expédition du BL ' || $3,
                consumed_at = CASE WHEN qty_consumed + $2 + $8 >= qty_reserved THEN now() ELSE consumed_at END,
                consumed_by = $4,
                consumed_stock_movement_id = $5::uuid,
                correlation_id = $6::uuid,
                updated_at = now(),
                updated_by = $4
            WHERE id = $1::uuid
              AND status = 'ACTIVE'
              AND qty_consumed + $2 <= qty_reserved + $8
              AND (qty_prepared = 0 OR qty_prepared + $8 >= $2)
              AND (
                commande_ligne_affaire_allocation_id IS NULL
                OR commande_ligne_affaire_allocation_id = $7::bigint
              )
            RETURNING id::text AS id
          `,
          [reservationId, consumedQty, snapshot.header.numero, userId, movementId, correlationId, consumption.canonicalAllocationId, EPSILON]
        )
        if ((reservationUpdated.rowCount ?? 0) !== 1) {
          throw new HttpError(409, "RESERVATION_CONSUME_FAILED", "La réservation du BL a changé avant sa consommation.")
        }
      }
    }

    const deliveredByCanonicalAllocation = new Map<number, number>()
    for (const allocation of snapshot.allocations) {
      const canonicalAllocationId = allocation.commande_ligne_affaire_allocation_id
        ?? allocation.reservation_commande_ligne_affaire_allocation_id
      if (canonicalAllocationId === null) continue
      deliveredByCanonicalAllocation.set(
        canonicalAllocationId,
        (deliveredByCanonicalAllocation.get(canonicalAllocationId) ?? 0) + allocation.quantite
      )
    }
    for (const [canonicalAllocationId, deliveredQty] of deliveredByCanonicalAllocation) {
      const canonicalUpdated = await client.query<{ id: number }>(
        `
          UPDATE public.commande_ligne_affaire_allocation
          SET qty_delivered = qty_delivered + $2,
              qty_reserved = GREATEST(0, qty_reserved - $2),
              qty_remaining = GREATEST(0, qty_ordered - qty_delivered - $2),
              delivery_status = CASE
                WHEN qty_delivered + $2 + $3 >= qty_ordered THEN 'LIVREE'
                WHEN qty_delivered + $2 > 0 THEN 'PARTIELLEMENT_LIVREE'
                ELSE 'A_PREPARER'
              END,
              allocation_version = allocation_version + 1,
              updated_at = now()
          WHERE id = $1
            AND qty_delivered + $2 <= qty_ordered + $3
          RETURNING id
        `,
        [canonicalAllocationId, deliveredQty, EPSILON]
      )
      if ((canonicalUpdated.rowCount ?? 0) !== 1) {
        throw new HttpError(409, "CANONICAL_ALLOCATION_CONSUME_FAILED", "L’allocation canonique a changé avant la confirmation d’expédition.")
      }
    }
    const updated = await client.query<{ row_version: number }>(
      `
        UPDATE public.bon_livraison
        SET statut = 'SHIPPED',
            date_expedition = COALESCE(date_expedition, CURRENT_DATE),
            updated_at = now(),
            updated_by = $2
        WHERE id = $1::uuid
          AND statut = 'READY'
        RETURNING row_version::int AS row_version
      `,
      [bonLivraisonId, userId]
    )
    const rowVersion = updated.rows[0]?.row_version
    if (!rowVersion) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Le statut du BL a changé pendant l’expédition.")
    }

    await captureShipmentPromises(client, bonLivraisonId)
    // SHIPPED is the legal/operational boundary. Queue exactly one official
    // artifact from the locked, persisted rows before the shipment commits.
    const authoritativeSnapshot = await queueCreationPdfArchive(client, await buildShippedDeliveryArtifactInput(client, {
      deliveryId: bonLivraisonId,
      actorUserId: userId,
      sourceRevision: `${rowVersion}:${correlationId}`,
    }))
    await enqueueIntercompanyShipmentDispatchedTx(client, {
      deliveryId: bonLivraisonId,
      deliveryNumber: snapshot.header.numero,
      deliveryRevision: rowVersion,
      commandId: snapshot.header.commande_id,
      authoritativeSnapshot: { id: authoritativeSnapshot.id, snapshotSha256: authoritativeSnapshot.snapshotSha256 },
    })

    await insertLivraisonEvent(client, {
      bon_livraison_id: bonLivraisonId,
      event_type: "SHIPMENT_VALIDATED",
      user_id: userId,
      old_values: { statut: "READY" },
      new_values: {
        statut: "SHIPPED",
        stock_movement_ids: movementIds,
        document_pack: preview.document_pack,
        quality_release: {
          state: qualityRelease.state,
          preview_sha256: qualityRelease.preview_sha256,
          policy: qualityRelease.policy,
          derogation_ids: qualityRelease.derogation_ids,
        },
        correlation_id: correlationId,
        invoice_created: false,
        commentaire: body.commentaire ?? null,
      },
    })
    await client.query(
      `
        INSERT INTO public.erp_outbox_events (
          event_key,
          aggregate_type,
          aggregate_id,
          event_type,
          payload,
          correlation_id
        )
        VALUES ($1,'BON_LIVRAISON',$2,'DELIVERY.SHIPPED',$3::jsonb,$4::uuid)
        ON CONFLICT (event_key) DO NOTHING
      `,
      [
        `delivery.shipped:${bonLivraisonId}`,
        bonLivraisonId,
        JSON.stringify({
          bon_livraison_id: bonLivraisonId,
          numero: snapshot.header.numero,
          commande_id: snapshot.header.commande_id,
          affaire_id: snapshot.header.affaire_id,
          stock_movement_ids: movementIds,
          document_pack: preview.document_pack,
          quality_release: {
            state: qualityRelease.state,
            preview_sha256: qualityRelease.preview_sha256,
            policy: qualityRelease.policy,
            derogation_ids: qualityRelease.derogation_ids,
          },
          ...shipmentBillingBoundary(),
        }),
        correlationId,
      ]
    )
    await repoInsertAuditLog({
      user_id: userId,
      body: {
        event_type: "ACTION",
        action: "livraisons.shipped",
        page_key: "livraisons",
        entity_type: "bon_livraison",
        entity_id: bonLivraisonId,
        path: `/api/v1/livraisons/${bonLivraisonId}/ship`,
        client_session_id: null,
        details: {
          bon_livraison_numero: snapshot.header.numero,
          stock_movement_ids: movementIds,
          correlation_id: correlationId,
          invoice_created: false,
          quality_release_state: qualityRelease.state,
          quality_release_preview_sha256: qualityRelease.preview_sha256,
          quality_policy_id: qualityRelease.policy?.id ?? null,
          quality_policy_sha256: qualityRelease.policy?.rules_sha256 ?? null,
          quality_derogation_ids: qualityRelease.derogation_ids,
        },
      },
      ip: null,
      user_agent: null,
      device_type: null,
      os: null,
      browser: null,
      tx: client,
    })

    await syncCommandesAfterShipment(client, bonLivraisonId, userId)

    const result: BonLivraisonShipResult = {
      id: bonLivraisonId,
      statut: "SHIPPED",
      row_version: rowVersion,
      stock_movement_ids: movementIds,
      correlation_id: correlationId,
      idempotent_replay: false,
      billing_event: "DELIVERY.SHIPPED",
      invoice_created: false,
    }
    await client.query(
      `
        INSERT INTO public.bon_livraison_command_receipts (
          actor_user_id,
          idempotency_key,
          request_hash,
          command_type,
          bon_livraison_id,
          request_payload,
          result_payload,
          correlation_id
        )
        VALUES ($1,$2,$3,'SHIP',$4::uuid,$5::jsonb,$6::jsonb,$7::uuid)
      `,
      [
        userId,
        idempotencyKey,
        requestHash,
        bonLivraisonId,
        JSON.stringify(requestPayload),
        JSON.stringify(result),
        correlationId,
      ]
    )
    return result
  })
}

export async function repoListLivraisonProofs(
  bonLivraisonId: string,
  queryable: Queryable = pool
): Promise<BonLivraisonDeliveryProof[]> {
  const result = await queryable.query<BonLivraisonDeliveryProof>(
    `
      SELECT
        proof.id::text AS id,
        proof.bon_livraison_id::text AS bon_livraison_id,
        proof.proof_type,
        proof.delivered_at::text AS delivered_at,
        proof.received_by_name,
        proof.document_id::text AS document_id,
        document.document_name,
        proof.note,
        proof.correlation_id::text AS correlation_id,
        CASE
          WHEN actor.id IS NULL THEN NULL
          ELSE json_build_object(
            'id', actor.id,
            'username', actor.username,
            'name', actor.name,
            'surname', actor.surname,
            'label', trim(concat_ws(' ', actor.name, actor.surname, actor.username))
          )
        END AS created_by,
        proof.created_at::text AS created_at
      FROM public.bon_livraison_delivery_proofs proof
      LEFT JOIN public.documents_clients document ON document.id = proof.document_id
      LEFT JOIN public.users actor ON actor.id = proof.created_by
      WHERE proof.bon_livraison_id = $1::uuid
      ORDER BY proof.created_at DESC, proof.id DESC
    `,
    [bonLivraisonId]
  )
  return result.rows
}

export async function repoCreateLivraisonProof(
  bonLivraisonId: string,
  body: LivraisonProofBodyDTO,
  userId: number
): Promise<BonLivraisonDeliveryProof> {
  const client = await pool.connect()
  const proofId = await withRealtimeOutboxTransaction(client, async (client) => {
    const delivery = await client.query<{ statut: string }>(
      `SELECT statut FROM public.bon_livraison WHERE id = $1::uuid FOR UPDATE`,
      [bonLivraisonId]
    )
    const row = delivery.rows[0] ?? null
    if (!row) throw new HttpError(404, "BON_LIVRAISON_NOT_FOUND", "Bon de livraison not found")
    if (row.statut !== "SHIPPED" && row.statut !== "DELIVERED") {
      throw new HttpError(409, "PROOF_NOT_ALLOWED", "Une preuve ne peut être ajoutée qu’après expédition.")
    }
    if (body.document_id) {
      const linked = await client.query<{ ok: number }>(
        `
          SELECT 1::int AS ok
          FROM public.bon_livraison_documents
          WHERE bon_livraison_id = $1::uuid
            AND document_id = $2::uuid
        `,
        [bonLivraisonId, body.document_id]
      )
      if (!linked.rows[0]?.ok) {
        throw new HttpError(
          409,
          "PROOF_DOCUMENT_NOT_LINKED",
          "Le document de preuve doit d’abord être rattaché au bon de livraison."
        )
      }
    }
    const correlationId = crypto.randomUUID()
    const inserted = await client.query<{ id: string }>(
      `
        INSERT INTO public.bon_livraison_delivery_proofs (
          bon_livraison_id,
          proof_type,
          delivered_at,
          received_by_name,
          document_id,
          note,
          correlation_id,
          created_by
        )
        VALUES ($1::uuid,$2,$3::timestamptz,$4,$5::uuid,$6,$7::uuid,$8)
        RETURNING id::text AS id
      `,
      [
        bonLivraisonId,
        body.proof_type,
        body.delivered_at,
        body.received_by_name ?? null,
        body.document_id ?? null,
        body.note ?? null,
        correlationId,
        userId,
      ]
    )
    const proofId = inserted.rows[0]?.id
    if (!proofId) throw new Error("Failed to create delivery proof")
    await insertLivraisonEvent(client, {
      bon_livraison_id: bonLivraisonId,
      event_type: "DELIVERY_PROOF_ADDED",
      user_id: userId,
      new_values: {
        proof_id: proofId,
        proof_type: body.proof_type,
        delivered_at: body.delivered_at,
        document_id: body.document_id ?? null,
        correlation_id: correlationId,
      },
    })
    await repoInsertAuditLog({
      user_id: userId,
      body: {
        event_type: "ACTION",
        action: "livraisons.delivery_proof.added",
        page_key: "livraisons",
        entity_type: "bon_livraison",
        entity_id: bonLivraisonId,
        path: `/api/v1/livraisons/${bonLivraisonId}/proofs`,
        client_session_id: null,
        details: {
          proof_id: proofId,
          proof_type: body.proof_type,
          document_id: body.document_id ?? null,
          correlation_id: correlationId,
        },
      },
      ip: null,
      user_agent: null,
      device_type: null,
      os: null,
      browser: null,
      tx: client,
    })
    return proofId
  })
  const proofs = await repoListLivraisonProofs(bonLivraisonId)
  const proof = proofs.find((item) => item.id === proofId)
  if (!proof) throw new Error("Failed to reload delivery proof")
  return proof
}
