import db from "../../../config/database";
import { RESERVATION_POSITION_SQL, RESERVATION_ALERT_SQL, RESERVED_REMAINING_SQL } from "./reservation-alert.sql";
import type { PoolClient } from "pg";
import { assertLegacyMaterialWrite } from "./of-material-write-guard";
import { assertMaterialReservationOriginTx } from '../../production/repository/of-material-policy.repository';
import { effectivePreparationVersionSql } from "../../production/repository/effective-preparation-version.sql";
import { HttpError } from "../../../utils/httpError";
import { readTrackedMaterialBarInventoryTx, planMaterialBarReservation, allocateMaterialBarReservationTx, releaseMaterialBarReservationTx, reservationHasPhysicalBarsTx } from './material-bar-holds.repository';
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { assertOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository";
import type {
  StockReservationDetail,
  StockReservationEvent,
  StockReservationListItem,
} from "../types/stock-reservation.types";
import type {
  ConsumeStockReservationBodyDTO,
  CreateStockReservationBodyDTO,
  ListStockReservationsQueryDTO,
  StockReservationActionBodyDTO,
} from "../validators/stock-reservation.validators";
import {
  assertStockConsumptionAllowed,
  beginStockCommand,
  completeStockCommand,
  getEmplacementMapping,
  lockStockStates,
  stockTargetKey,
  type AuditContext,
} from "./stock.repository";

type Paginated<T> = { items: T[]; total: number };

function reservationSortColumn(sortBy: ListStockReservationsQueryDTO["sortBy"]): string {
  switch (sortBy) {
    case "updated_at":
      return "reservation.updated_at";
    case "expires_at":
      return "reservation.expires_at";
    case "qty_reserved":
      return "reservation.qty_reserved";
    default:
      return "reservation.created_at";
  }
}

function reservationSortDirection(sortDir: ListStockReservationsQueryDTO["sortDir"]): "ASC" | "DESC" {
  return sortDir === "asc" ? "ASC" : "DESC";
}

function sourceReference(body: CreateStockReservationBodyDTO): {
  source_type: string;
  source_id: string;
  commande_ligne_id: number | null;
  of_id: number | null;
  bon_livraison_ligne_id: string | null;
  affaire_id: number | null;
} {
  switch (body.source.source_type) {
    case "COMMANDE_LIGNE":
      return {
        source_type: body.source.source_type,
        source_id: String(body.source.commande_ligne_id),
        commande_ligne_id: body.source.commande_ligne_id,
        of_id: null,
        bon_livraison_ligne_id: null,
        affaire_id: null,
      };
    case "OF":
      return {
        source_type: body.source.source_type,
        source_id: String(body.source.of_id),
        commande_ligne_id: null,
        of_id: body.source.of_id,
        bon_livraison_ligne_id: null,
        affaire_id: null,
      };
    case "BON_LIVRAISON_LIGNE":
      return {
        source_type: body.source.source_type,
        source_id: body.source.bon_livraison_ligne_id,
        commande_ligne_id: null,
        of_id: null,
        bon_livraison_ligne_id: body.source.bon_livraison_ligne_id,
        affaire_id: null,
      };
    case "AFFAIRE":
      return {
        source_type: body.source.source_type,
        source_id: String(body.source.affaire_id),
        commande_ligne_id: null,
        of_id: null,
        bon_livraison_ligne_id: null,
        affaire_id: body.source.affaire_id,
      };
  }
}

const RESERVATION_SELECT = `
  SELECT
    reservation.id::text AS id,
    reservation.article_id::text AS article_id,
    article.code AS article_code,
    article.designation AS article_designation,
    reservation.location_id::text AS location_id,
    emplacement.magasin_id::text AS magasin_id,
    COALESCE(magasin.code, magasin.code_magasin)::text AS magasin_code,
    emplacement.id::int AS emplacement_id,
    emplacement.code AS emplacement_code,
    reservation.lot_id::text AS lot_id,
    lot.lot_code,
    reservation.stock_batch_id::text AS stock_batch_id,
    reservation.qty_reserved::float8 AS qty_reserved,
    ${RESERVED_REMAINING_SQL}::float8 AS qty_remaining,
    reservation_unit.code::text AS unit_code,
    ${RESERVATION_ALERT_SQL} AS risk_reason,
    reservation.source_type,
    reservation.source_id,
    reservation.status,
    reservation.reason,
    reservation.expires_at::text AS expires_at,
    reservation.released_at::text AS released_at,
    reservation.consumed_at::text AS consumed_at,
    reservation.consumed_stock_movement_id::text AS consumed_stock_movement_id,
    reservation.row_version::int AS row_version,
    reservation.correlation_id::text AS correlation_id,
    reservation.updated_at::text AS updated_at,
    reservation.created_at::text AS created_at
  FROM public.stock_reservations reservation
  JOIN public.articles article ON article.id = reservation.article_id
  LEFT JOIN public.emplacements emplacement ON emplacement.location_id = reservation.location_id
  ${RESERVATION_POSITION_SQL}
  LEFT JOIN public.units reservation_unit ON reservation_unit.id = reservation_level.unit_id
  LEFT JOIN public.magasins magasin ON magasin.id = emplacement.magasin_id
  LEFT JOIN public.lots lot ON lot.id = reservation.lot_id
`;

export async function repoListStockReservations(
  filters: ListStockReservationsQueryDTO
): Promise<Paginated<StockReservationListItem>> {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 50;
  const offset = (page - 1) * pageSize;
  const values: unknown[] = [];
  const where: string[] = [];
  const push = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  if (filters.article_id) where.push(`reservation.article_id = ${push(filters.article_id)}::uuid`);
  if (filters.magasin_id) where.push(`emplacement.magasin_id = ${push(filters.magasin_id)}::uuid`);
  if (filters.emplacement_id) where.push(`emplacement.id = ${push(filters.emplacement_id)}::bigint`);
  if (filters.lot_id) where.push(`reservation.lot_id = ${push(filters.lot_id)}::uuid`);
  if (filters.at_risk) where.push(`reservation.status = 'ACTIVE' AND (${RESERVATION_ALERT_SQL}) IS NOT NULL`);
  if (filters.status) where.push(`reservation.status = ${push(filters.status)}`);
  if (filters.source_type) where.push(`reservation.source_type = ${push(filters.source_type)}`);
  if (filters.q) {
    const query = `%${filters.q.replace(/[%_]/g, "\\$&")}%`;
    const p = push(query);
    where.push(
      `(
        article.code ILIKE ${p} ESCAPE '\\'
        OR article.designation ILIKE ${p} ESCAPE '\\'
        OR COALESCE(lot.lot_code, '') ILIKE ${p} ESCAPE '\\'
        OR reservation.source_id ILIKE ${p} ESCAPE '\\'
      )`
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const count = await db.query<{ total: number }>(
    `
      SELECT COUNT(*)::int AS total
      FROM public.stock_reservations reservation
      JOIN public.articles article ON article.id = reservation.article_id
      LEFT JOIN public.emplacements emplacement ON emplacement.location_id = reservation.location_id
      LEFT JOIN public.lots lot ON lot.id = reservation.lot_id
      ${filters.at_risk ? RESERVATION_POSITION_SQL : ""}
      ${whereSql}
    `,
    values
  );
  const rows = await db.query<StockReservationListItem>(
    `
      ${RESERVATION_SELECT}
      ${whereSql}
      ORDER BY ${reservationSortColumn(filters.sortBy)} ${reservationSortDirection(filters.sortDir)}, reservation.id
      LIMIT $${values.length + 1}
      OFFSET $${values.length + 2}
    `,
    [...values, pageSize, offset]
  );
  return { items: rows.rows, total: count.rows[0]?.total ?? 0 };
}

export async function repoGetStockReservation(id: string, tx: Pick<PoolClient,"query"> = db): Promise<StockReservationDetail | null> {
  const reservation = await tx.query<StockReservationListItem>(
    `${RESERVATION_SELECT} WHERE reservation.id = $1::uuid`,
    [id]
  );
  const row = reservation.rows[0] ?? null;
  if (!row) return null;

  const events = await tx.query<StockReservationEvent>(
    `
      SELECT
        id::text AS id,
        event_type,
        old_values,
        new_values,
        actor_user_id,
        correlation_id::text AS correlation_id,
        created_at::text AS created_at
      FROM public.stock_reservation_event_log
      WHERE reservation_id = $1::uuid
      ORDER BY created_at DESC, id DESC
      LIMIT 500
    `,
    [id]
  );
  return { reservation: row, events: events.rows };
}

type CutReservationSource = { sourceRef: string; technicalVersion: string };

async function assertCutReservationSourceTx(
  tx: PoolClient, ofId: number, articleId: string, cutSource: CutReservationSource,
) {
  const { rowCount } = await tx.query(`
    SELECT o.id FROM public.ordres_fabrication o
    JOIN public.pieces_techniques_achats p ON p.piece_technique_id=o.piece_technique_id
      AND p.piece_technique_version_id=$3::uuid AND p.id=$2::uuid
    WHERE o.id=$1 AND o.technical_snapshot_sha256 IS NULL AND p.type_achat='MATIERE'
      AND p.article_id=$4::uuid AND ${effectivePreparationVersionSql("o")}=$3::uuid
    FOR UPDATE OF o`,
    [ofId, cutSource.sourceRef, cutSource.technicalVersion, articleId],
  );
  if (!rowCount) throw new HttpError(409, "OF_CUT_SOURCE_CHANGED",
    "Le besoin matière de cette version n’est plus disponible. Rechargez le plan de coupe.");
}

export async function repoCreateStockReservation(
  body: CreateStockReservationBodyDTO,
  audit: AuditContext,
  idempotencyKey: string,
  transaction?: PoolClient,
  materialNeedId?: string,
  cutSource?: CutReservationSource,
): Promise<StockReservationDetail> {
  const client = transaction ?? await db.connect();
  try {
    if (!transaction) await client.query("BEGIN");
    const command = await beginStockCommand(client, {
      audit,
      idempotency_key: idempotencyKey,
      command_type: "RESERVATION_CREATE",
      request_payload: cutSource ? { ...body, cutSource } : body,
    });
    if (command.existing) {
      if (!transaction) await client.query("COMMIT");
      const existing = await repoGetStockReservation(command.existing.resource_id, client);
      if (!existing) throw new Error("Idempotent reservation receipt points to a missing reservation");
      return existing;
    }

    if (cutSource) {
      if (body.source.source_type !== "OF" || materialNeedId || !body.lot_id || !body.barAllocations?.length) {
        throw new HttpError(422, "OF_CUT_SOURCE_INVALID", "Réservez des barres exactes pour ce besoin de préparation d’OF.");
      }
      await assertCutReservationSourceTx(client, body.source.of_id, body.article_id, cutSource);
    } else if (body.source.source_type === "OF" && !materialNeedId) {
      await assertLegacyMaterialWrite(client, body.source.of_id, body.article_id);
    }
    if (body.source.source_type === 'OF')
      await assertMaterialReservationOriginTx(client, body.source.of_id, materialNeedId, body.lot_id, body.article_id);

    const article = await client.query<{ stock_managed: boolean; lot_tracking: boolean; consumption_mode:string }>(
      `SELECT stock_managed, lot_tracking, consumption_mode FROM public.articles WHERE id = $1::uuid`,
      [body.article_id]
    );
    const articleSettings = article.rows[0] ?? null;
    if (!articleSettings) throw new HttpError(400, "INVALID_ARTICLE", "Unknown article_id");
    if(articleSettings.consumption_mode==="GLOBAL_PACK")throw new HttpError(409,"SHARED_CONSUMABLE_RESERVATION_FORBIDDEN","Ce consommable est partagé : aucune quantité n’est réservée à un OF.");
    if (!articleSettings.stock_managed) {
      throw new HttpError(409, "ARTICLE_NOT_STOCK_MANAGED", "Article is not managed in stock");
    }
    if (articleSettings.lot_tracking && !body.lot_id) {
      throw new HttpError(409, "LOT_REQUIRED", "A lot-tracked article requires lot_id");
    }

    const location = await getEmplacementMapping(
      client,
      body.magasin_id,
      body.emplacement_id,
      "src"
    );
    const level = await client.query<{ id: string }>(
      `
        SELECT id::text AS id
        FROM public.stock_levels
        WHERE article_id = $1::uuid
          AND location_id = $2::uuid
        LIMIT 1
      `,
      [body.article_id, location.location_id]
    );
    const stockLevelId = level.rows[0]?.id;
    if (!stockLevelId) {
      throw new HttpError(409, "INSUFFICIENT_STOCK", "No stock level exists at this emplacement");
    }

    let stockBatchId: string | null = null;
    let qualityDecision: Awaited<ReturnType<typeof assertOperationalLotQualityEligibility>> | null = null;
    if (body.lot_id) {
      const batch = await client.query<{ id: string }>(
        `
          SELECT batch.id::text AS id
          FROM public.stock_batches batch
          JOIN public.lots lot
            ON lot.id = batch.lot_id
           AND lot.article_id = $3::uuid
          WHERE batch.stock_level_id = $1::uuid
            AND batch.lot_id = $2::uuid
          LIMIT 1
        `,
        [stockLevelId, body.lot_id, body.article_id]
      );
      stockBatchId = batch.rows[0]?.id ?? null;
      if (!stockBatchId) {
        throw new HttpError(409, "STOCK_BATCH_MISSING", "The lot has no stock batch at this emplacement");
      }
      qualityDecision = await assertOperationalLotQualityEligibility({
        client,
        lotId: body.lot_id,
        stockBatchId,
        qty: body.qty,
        purpose: "RESERVE",
      });
    }

    const states = await lockStockStates(client, [
      { stock_level_id: stockLevelId, stock_batch_id: stockBatchId },
    ]);
    const state = states.get(
      stockTargetKey({ stock_level_id: stockLevelId, stock_batch_id: stockBatchId })
    );
    if (!state) throw new Error("Locked reservation stock state missing");
    assertStockConsumptionAllowed(state, { movement_type: "RESERVE", qty: body.qty });
    const barInventory = await readTrackedMaterialBarInventoryTx(client, stockBatchId);
    const barPlan = planMaterialBarReservation(barInventory, body.qty, body.barAllocations);

    await client.query(
      `
        UPDATE public.stock_levels
        SET qty_reserved = qty_reserved + $2,
            updated_at = now(),
            updated_by = $3
        WHERE id = $1::uuid
      `,
      [stockLevelId, body.qty, audit.user_id]
    );
    if (stockBatchId) {
      await client.query(
        `
          UPDATE public.stock_batches
          SET qty_reserved = qty_reserved + $2
          WHERE id = $1::uuid
        `,
        [stockBatchId, body.qty]
      );
    }

    const source = sourceReference(body);
    // A material complement extends the hold for the same source and lot.
    // The stock/quality locks above serialize the available increment; the
    // unique index remains the final protection against duplicate holds.
    const inserted = await client.query<{ id: string; qty_reserved: number }>(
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
          of_id,
          bon_livraison_ligne_id,
          affaire_id,
          status,
          reason,
          expires_at,
          correlation_id,
          created_by,
          updated_by,
          material_need_id${cutSource ? ', cut_source_ref, cut_version_id' : ''}
        )
        VALUES (
          $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,
          $8::bigint,$9::bigint,$10::uuid,$11::bigint,
          'ACTIVE',$12,$13::timestamptz,$14::uuid,$15,$15,$16::uuid${cutSource ? ',$17::uuid,$18::uuid' : ''}
        )
        ON CONFLICT ${cutSource
          ? `(of_id,cut_version_id,cut_source_ref,article_id,location_id,lot_id)
            WHERE status='ACTIVE' AND lot_id IS NOT NULL AND material_need_id IS NULL AND cut_source_ref IS NOT NULL`
          : `(material_need_id,article_id,location_id,lot_id)
            WHERE status='ACTIVE' AND lot_id IS NOT NULL AND material_need_id IS NOT NULL`}
        DO UPDATE SET
          qty_reserved = stock_reservations.qty_reserved + EXCLUDED.qty_reserved,
          reason = EXCLUDED.reason,
          correlation_id = EXCLUDED.correlation_id,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
        WHERE stock_reservations.source_type = EXCLUDED.source_type
          AND stock_reservations.source_id = EXCLUDED.source_id
          AND stock_reservations.stock_batch_id IS NOT DISTINCT FROM EXCLUDED.stock_batch_id
          AND (stock_reservations.expires_at IS NULL OR stock_reservations.expires_at > now())
        RETURNING id::text AS id, qty_reserved::float8 AS qty_reserved
      `,
      [
        body.article_id,
        location.location_id,
        body.lot_id ?? null,
        stockBatchId,
        body.qty,
        source.source_type,
        source.source_id,
        source.commande_ligne_id,
        source.of_id,
        source.bon_livraison_ligne_id,
        source.affaire_id,
        body.reason,
        body.expires_at ?? null,
        command.correlation_id,
        audit.user_id,
        materialNeedId ?? null,
        ...(cutSource ? [cutSource.sourceRef, cutSource.technicalVersion] : []),
      ]
    );
    const reservationId = inserted.rows[0]?.id;
    if (!reservationId) throw new HttpError(409, 'MATERIAL_RESERVATION_CHANGED',
      'La réservation existante est expirée ou ne correspond plus à ce besoin. Relisez ses affectations avant de la compléter.');
    if (barInventory) await allocateMaterialBarReservationTx(client, barInventory, barPlan, {
      reservationId, actor:audit.user_id, commandKey:command.correlation_id, reason:body.reason,
    });

    if (qualityDecision) {
      await repoInsertAuditLog({
        user_id: audit.user_id,
        body: {
          event_type: "ACTION",
          action: "stock.reservation.quality_gate_passed",
          page_key: audit.page_key,
          entity_type: "stock_reservation",
          entity_id: reservationId,
          path: audit.path,
          client_session_id: audit.client_session_id,
          details: qualityDecision,
        },
        ip: audit.ip,
        user_agent: audit.user_agent,
        device_type: audit.device_type,
        os: audit.os,
        browser: audit.browser,
        tx: client,
      });
    }

    await completeStockCommand(client, {
      audit,
      command,
      command_type: "RESERVATION_CREATE",
      resource_type: "stock_reservation",
      resource_id: reservationId,
      result_payload: {
        reservation_id: reservationId,
        status: "ACTIVE",
        qty_reserved: inserted.rows[0]!.qty_reserved,
        qty_added: body.qty,
      },
    });
    if (!transaction) await client.query("COMMIT");

    const out = await repoGetStockReservation(reservationId, client);
    if (!out) throw new Error("Failed to reload stock reservation");
    return out;
  } catch (error) {
    if (!transaction) await client.query("ROLLBACK");
    const pgCode = (error as { code?: unknown })?.code;
    if (pgCode === "23503") {
      throw new HttpError(409, "INVALID_SOURCE_REFERENCE", "Reservation source does not exist");
    }
    throw error;
  } finally {
    if (!transaction) client.release();
  }
}

async function transitionReservation(
  id: string,
  audit: AuditContext,
  idempotencyKey: string,
  args:
    | {
        command_type: "RESERVATION_RELEASE";
        body: StockReservationActionBodyDTO;
        quarantineBarId?: string;
      }
    | {
        command_type: "RESERVATION_CONSUME";
        body: ConsumeStockReservationBodyDTO;
      },
  transaction?: PoolClient,
): Promise<StockReservationDetail | null> {
  const client = transaction ?? await db.connect();
  try {
    if (!transaction) await client.query("BEGIN");
    const command = await beginStockCommand(client, {
      audit,
      idempotency_key: idempotencyKey,
      command_type: args.command_type,
      request_payload: { reservation_id: id, ...args.body,
        ...(args.command_type === "RESERVATION_RELEASE" && args.quarantineBarId ? { quarantineBarId: args.quarantineBarId } : {}) },
    });
    if (command.existing) {
      if (!transaction) await client.query("COMMIT");
      return await repoGetStockReservation(command.existing.resource_id, client);
    }

    // Read the identity first without taking the reservation row lock.  The
    // Quality gate locks lot/control then observes reservations; taking this
    // row lock first would deadlock a concurrent writer that already holds the
    // lot lock and is reading ACTIVE commitments.  We lock and re-validate the
    // reservation immediately after the gate.
    const reservationIdentity = await client.query<{
      lot_id: string | null;
    }>(
      `SELECT lot_id::text AS lot_id FROM public.stock_reservations WHERE id = $1::uuid`,
      [id]
    );
    const identity = reservationIdentity.rows[0] ?? null;
    if (!identity) {
      if (!transaction) await client.query("ROLLBACK");
      return null;
    }
    // Match inventory/grouping's lot-first order without requiring quality
    // release: cancelling a reservation must remain possible on a blocked lot.
    if (args.command_type === 'RESERVATION_RELEASE' && identity.lot_id)
      await client.query('SELECT id FROM public.lots WHERE id=$1::uuid FOR UPDATE', [identity.lot_id]);
    const qualityDecision = args.command_type === "RESERVATION_CONSUME" && identity.lot_id
      ? await assertOperationalLotQualityEligibility({
          client,
          lotId: identity.lot_id,
          // The ACTIVE reservation already spends this release entitlement.
          // Consumption validates current state without charging it twice.
          qty: 0,
          purpose: "RESERVE",
        })
      : null;

    const reservation = await client.query<{
      source_type: string;
      source_id: string;
      article_id: string;
      location_id: string;
      lot_id: string | null;
      stock_batch_id: string | null;
      qty_reserved: number;
      qty_consumed: number;
      qty_prepared: number;
      material_need_id:string|null;
      status: string;
      row_version: number;
    }>(
      `
        SELECT
          source_type, source_id,
          article_id::text AS article_id,
          location_id::text AS location_id,
          lot_id::text AS lot_id,
          stock_batch_id::text AS stock_batch_id,
          qty_reserved::float8 AS qty_reserved,
          qty_consumed::float8 AS qty_consumed,qty_prepared::float8 AS qty_prepared,material_need_id::text AS material_need_id,
          status,
          row_version::int AS row_version
        FROM public.stock_reservations
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [id]
    );
    const row = reservation.rows[0] ?? null;
    if (!row) {
      if (!transaction) await client.query("ROLLBACK");
      return null;
    }
    const quarantineBar = args.command_type === "RESERVATION_RELEASE" && transaction ? args.quarantineBarId : undefined;
    if ((row.source_type === "BAR_QUARANTINE" || quarantineBar) &&
        (!quarantineBar || row.source_type !== "BAR_QUARANTINE" || row.source_id !== quarantineBar)) {
      throw new HttpError(409, "BAR_QUARANTINE_PROTECTED", "Cette barre est en quarantaine. Ouvrez son lot dans Stock pour la libérer.");
    }
    if (row.status !== "ACTIVE") {
      throw new HttpError(409, "INVALID_STATUS", "Only ACTIVE reservations can transition");
    }
    if (row.row_version !== args.body.expected_version) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Reservation version has changed");
    }
    if (transaction && args.command_type === "RESERVATION_RELEASE" && row.qty_consumed > 0) {
      throw new HttpError(409, "ORDER_STOCK_CONSUMED", "Du stock a déjà été consommé pour cette commande. Annulation refusée.");
    }
    if(args.command_type==='RESERVATION_CONSUME'&&row.material_need_id)
      throw new HttpError(409,'MATERIAL_DEBIT_REQUIRED','Enregistrez cette consommation depuis le débit matière de l’opération OF.');
    if (args.command_type === 'RESERVATION_CONSUME' && await reservationHasPhysicalBarsTx(client, id))
      throw new HttpError(409, 'MATERIAL_BAR_DEBIT_REQUIRED', 'Sélectionnez la barre et sa longueur depuis le module découpe pour enregistrer sa sortie.');
    if(args.command_type==='RESERVATION_RELEASE'&&Number(row.qty_prepared??0)>0)
      throw new HttpError(409,'RESERVATION_ALREADY_PREPARED','Annulez d’abord la préparation de livraison qui utilise cette réservation.');
    const remainingReserved=Math.max(0,Number(row.qty_reserved)-Number(row.qty_consumed??0));

    const level = await client.query<{ id: string }>(
      `
        SELECT id::text AS id
        FROM public.stock_levels
        WHERE article_id = $1::uuid
          AND location_id = $2::uuid
        LIMIT 1
      `,
      [row.article_id, row.location_id]
    );
    const stockLevelId = level.rows[0]?.id;
    if (!stockLevelId) throw new HttpError(409, "STOCK_LEVEL_MISSING", "Reservation stock level is missing");

    const states = await lockStockStates(client, [
      { stock_level_id: stockLevelId, stock_batch_id: row.stock_batch_id },
    ]);
    const state = states.get(
      stockTargetKey({ stock_level_id: stockLevelId, stock_batch_id: row.stock_batch_id })
    );
    if (!state) throw new Error("Locked reservation stock state missing");
    assertStockConsumptionAllowed(state, {
      movement_type: "UNRESERVE",
      qty: remainingReserved,
    });

    let consumedMovementId: string | null = null;
    if (args.command_type === "RESERVATION_CONSUME") {
      const movement = await client.query<{ id: string }>(
        `
          SELECT id::text AS id
          FROM public.stock_movements
          WHERE id = $1::uuid
            AND status::text = 'POSTED'
            AND movement_type::text = 'OUT'
            AND article_id = $2::uuid
            AND stock_level_id = $3::uuid
            AND (stock_batch_id IS NOT DISTINCT FROM $4::uuid)
            AND ABS(qty) + 1e-9 >= $5
          LIMIT 1
        `,
        [
          args.body.stock_movement_id,
          row.article_id,
          stockLevelId,
          row.stock_batch_id,
          remainingReserved,
        ]
      );
      consumedMovementId = movement.rows[0]?.id ?? null;
      if (!consumedMovementId) {
        throw new HttpError(
          409,
          "MOVEMENT_RESERVATION_MISMATCH",
          "A matching posted OUT movement is required to consume a reservation"
        );
      }
    }

    await client.query(
      `
        UPDATE public.stock_levels
        SET qty_reserved = qty_reserved - $2,
            updated_at = now(),
            updated_by = $3
        WHERE id = $1::uuid
      `,
      [stockLevelId, remainingReserved, audit.user_id]
    );
    if (row.stock_batch_id) {
      await client.query(
        `
          UPDATE public.stock_batches
          SET qty_reserved = qty_reserved - $2
          WHERE id = $1::uuid
        `,
        [row.stock_batch_id, remainingReserved]
      );
    }

    const nextStatus = args.command_type === "RESERVATION_CONSUME" ? "CONSUMED" : "RELEASED";
    await client.query(
      `
        UPDATE public.stock_reservations
        SET
          status = $2,
          reason = $3,
          released_at = CASE WHEN $2 = 'RELEASED' THEN now() ELSE released_at END,
          released_by = CASE WHEN $2 = 'RELEASED' THEN $4 ELSE released_by END,
          consumed_at = CASE WHEN $2 = 'CONSUMED' THEN now() ELSE consumed_at END,
          consumed_by = CASE WHEN $2 = 'CONSUMED' THEN $4 ELSE consumed_by END,
          qty_consumed = CASE WHEN $2 = 'CONSUMED' THEN qty_reserved ELSE qty_consumed END,
          consumed_stock_movement_id = $5::uuid,
          correlation_id = $6::uuid,
          updated_at = now(),
          updated_by = $4
        WHERE id = $1::uuid
      `,
      [
        id,
        nextStatus,
        args.body.reason,
        audit.user_id,
        consumedMovementId,
        command.correlation_id,
      ]
    );

    if (args.command_type === 'RESERVATION_RELEASE') await releaseMaterialBarReservationTx(client, {
      reservationId:id, actor:audit.user_id, commandKey:command.correlation_id, reason:args.body.reason,
    });
    await completeStockCommand(client, {
      audit,
      command,
      command_type: args.command_type,
      resource_type: "stock_reservation",
      resource_id: id,
      result_payload: {
        reservation_id: id,
        status: nextStatus,
        consumed_stock_movement_id: consumedMovementId,
      },
    });
    if (qualityDecision) {
      await repoInsertAuditLog({
        user_id: audit.user_id,
        body: {
          event_type: "ACTION",
          action: "stock.reservation.quality_gate_passed",
          page_key: audit.page_key,
          entity_type: "stock_reservation",
          entity_id: id,
          path: audit.path,
          client_session_id: audit.client_session_id,
          details: qualityDecision,
        },
        ip: audit.ip,
        user_agent: audit.user_agent,
        device_type: audit.device_type,
        os: audit.os,
        browser: audit.browser,
        tx: client,
      });
    }
    if (!transaction) await client.query("COMMIT");
    return await repoGetStockReservation(id, client);
  } catch (error) {
    if (!transaction) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (!transaction) client.release();
  }
}

export function repoReleaseStockReservation(
  id: string,
  body: StockReservationActionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockReservationDetail | null> {
  return transitionReservation(id, audit, idempotencyKey, {
    command_type: "RESERVATION_RELEASE",
    body,
  });
}

export function repoReleaseUnconsumedStockReservationTx(
  tx: PoolClient,
  id: string,
  body: StockReservationActionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string,
): Promise<StockReservationDetail | null> {
  return transitionReservation(id, audit, idempotencyKey, { command_type: "RESERVATION_RELEASE", body }, tx);
}

/** Called only by the lot decision or a coordinated transfer that keeps the hold. */
export function releaseBarHoldTx(
  tx: PoolClient, id: string, barId: string, body: StockReservationActionBodyDTO,
  audit: AuditContext, key: string,
) {
  return transitionReservation(id, audit, key, {
    command_type: "RESERVATION_RELEASE", body, quarantineBarId: barId,
  }, tx);
}

export function repoConsumeStockReservation(
  id: string,
  body: ConsumeStockReservationBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockReservationDetail | null> {
  return transitionReservation(id, audit, idempotencyKey, {
    command_type: "RESERVATION_CONSUME",
    body,
  });
}
