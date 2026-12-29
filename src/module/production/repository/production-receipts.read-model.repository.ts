import { mayReceiveProductionSql, receiptStillIntactSql } from "./receipt-print-safety"
import { packagingForOfSql, readPackagingPolicy } from "./receipt-packaging.repository"
import { componentCoverage, componentSourceIds } from "./component-supply.sql";
import {assemblySnapshotSql, readAssemblyOutputBlock} from "./assembly-output.repository"
import { internalReceiptLocation, receiptPieceIdentitySql } from "./internal-receipt-location";
import { resolveReceiptArticle } from "./production-receipt-unit.repository";
import pool from "../../../config/database";
import { readStockLaneRoutingTx } from "../../stock/repository/stock-lane-routing.repository";
import { readOfDeliveryAffairs, readOfDocumentCommercial } from "./of-document-commercial.repository";
import type { OfDeliveryAffair } from "../types/production.types";
import { HttpError } from "../../../utils/httpError";
import { readSymmetricOfMemberTx } from "./symmetric-of-split.repository";

export type OfReceiptContext = {
  packaging_policy?: ReturnType<typeof readPackagingPolicy>;
  of: {
    id: number;
    numero: string;
    piece_technique_id: string;
    piece_code: string;
    piece_designation: string;
    quantite_lancee: number;
    quantite_bonne: number;
    statut: string;
    updated_at: string;
    affaire_id: number | null;
    commande_id: number | null;
    commande_ligne_id: number | null;
    order_type: string | null;
    client_code: string | null;
    internal_location_code: string | null;
  };
  article_id: string;
  unite: string | null;
  received_qty_ok: number;
  qty_ok_receivable: number;
  assembly_issue_blocker?: string;
  default_location_id: string | null;
  delivery_affairs: OfDeliveryAffair[];
  finished_goods_location_id: string | null;
  final_output_coverage: { demand: number; already_covered: number; delivered_or_reserved: number } | null;
  assembly_targets: Array<{ of_id: number; number: string; remaining_quantity: number; due_date: string | null }>;
  stock_destinations: Array<{ lane: "DELIVERY" | "ASSEMBLY" | "FREE"; label: string }>;
  output_lots: Array<{
    lot_id: string;
    lot_code: string;
    lot_status: string;
    qty_ok: number;
    qty_scrap: number;
    qty_rework: number;
    updated_at: string;
  }>;
  existing_lots: Array<{
    lot_id: string;
    lot_code: string;
    lot_status: string;
    qty_on_hand: number;
    updated_at: string;
  }>;
  locations: {
    magasins: Array<{ id: string; code: string; name: string; is_active: boolean }>;
    emplacements: Array<{ id: number; magasin_id: string; code: string; name: string | null; location_id: string }>;
  };
};

export type OfTraceability = {
  output_lots: OfReceiptContext["output_lots"];
  receipts: Array<{
    receipt_id: string | null;
    stock_movement_id: string;
    has_label_batches: boolean;
    unit: string | null;
    movement_no: string | null;
    status: string;
    posted_at: string | null;
    qty: number;
    qty_scrap: number;
    qty_rework: number;
    quality_status: string | null;
    reservation_id: string | null;
    non_conformity_id: string | null;
    lot_id: string | null;
    lot_code: string | null;
    magasin_id: string | null;
    magasin_code: string | null;
    magasin_name: string | null;
    emplacement_id: number | null;
    emplacement_code: string | null;
    location_id: string | null;
  }>;
};

export async function repoGetOfReceiptContext(params: { of_id: number }): Promise<OfReceiptContext> {
  type OfRow = {
    packaging_policy: unknown;
    id: string;
    numero: string;
    piece_technique_id: string;
    article_id: string | null;
    piece_code: string;
    piece_designation: string;
    quantite_lancee: number;
    quantite_bonne: number;
    statut: string;
    updated_at: string;
    affaire_id: number | null;
    commande_id: number | null;
    commande_ligne_id: number | null;
    order_type: string | null;
    client_code: string | null;
    own_product: boolean | null;
    has_assembly: boolean;
  };

  const ofRes = await pool.query<OfRow>(
    `
      SELECT
        o.id::text AS id,
        ${packagingForOfSql("o")} AS packaging_policy,
        o.numero,
        o.piece_technique_id::text AS piece_technique_id,
        o.article_id::text AS article_id,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        o.quantite_lancee::float8 AS quantite_lancee,
        o.quantite_bonne::float8 AS quantite_bonne,
        o.statut::text AS statut,
        to_char(o.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
        o.affaire_id::bigint::int AS affaire_id,
        o.commande_id::bigint::int AS commande_id,
        o.commande_ligne_id::bigint::int AS commande_ligne_id,
        commande.order_type::text AS order_type,
        ${assemblySnapshotSql("o")} AS has_assembly,
        ${receiptPieceIdentitySql}
      FROM public.ordres_fabrication o
      JOIN public.pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN public.clients piece_client ON piece_client.client_id = pt.client_id
      LEFT JOIN public.commande_client commande ON commande.id = o.commande_id
      WHERE o.id = $1::bigint
      LIMIT 1
    `,
    [params.of_id]
  );
  const ofRow = ofRes.rows[0] ?? null;
  if (!ofRow) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable");

  const ofId = Number(ofRow.id);
  if (!Number.isFinite(ofId)) throw new Error("Invalid OF id");

  const article = await resolveReceiptArticle(pool, ofRow);
  const outputLotsRes = await pool.query<{
    lot_id: string;
    lot_code: string;
    lot_status: string;
    qty_ok: number;
    qty_scrap: number;
    qty_rework: number;
    updated_at: string;
  }>(
    `
      SELECT
        ool.lot_id::text AS lot_id,
        l.lot_code,
        l.lot_status,
        ool.qty_ok::float8 AS qty_ok,
        ool.qty_scrap::float8 AS qty_scrap,
        ool.qty_rework::float8 AS qty_rework,
        ool.updated_at::text AS updated_at
      FROM public.of_output_lots ool
      JOIN public.lots l ON l.id = ool.lot_id
      WHERE ool.of_id = $1::bigint
      ORDER BY ool.updated_at DESC, ool.id DESC
    `,
    [params.of_id]
  );
  const existingLotsRes = await pool.query<{
    lot_id: string;
    lot_code: string;
    lot_status: string;
    qty_on_hand: number;
    updated_at: string;
  }>(
    `
      SELECT
        l.id::text AS lot_id,
        l.lot_code,
        l.lot_status,
        COALESCE(SUM(sb.qty_total), 0)::float8 AS qty_on_hand,
        l.updated_at::text AS updated_at
      FROM public.lots l
      LEFT JOIN public.stock_batches sb ON sb.lot_id = l.id
      WHERE l.article_id = $1::uuid AND ${mayReceiveProductionSql("l")}
      GROUP BY l.id, l.lot_code, l.lot_status, l.updated_at
      ORDER BY l.updated_at DESC, l.lot_code ASC
      LIMIT 200
    `,
    [article.id]
  );

  const receivedQty = outputLotsRes.rows.reduce((acc, r) => acc + (Number.isFinite(r.qty_ok) ? r.qty_ok : 0), 0);
  const member = await readSymmetricOfMemberTx(pool, params.of_id);
  const splitCeiling = member ? (member.member_role === "COMMON" ? 0 : member.released_quantity ?? 0) : Infinity;
  const assemblyIssue=ofRow.has_assembly ? await readAssemblyOutputBlock(pool,params.of_id,Number(ofRow.quantite_bonne)) : null;
  const qtyOkReceivable = assemblyIssue ? 0 : Math.max(0, Math.min(Number(ofRow.quantite_bonne), splitCeiling) - receivedQty);

  const defaultSetting = await pool.query<{ value_text: string | null }>(
    `SELECT value_text FROM public.erp_settings WHERE key = 'stock.default_receipt_location' LIMIT 1`
  );
  const configuredDefaultLocationId = defaultSetting.rows[0]?.value_text ?? null;
  const locationCode = internalReceiptLocation(ofRow);
  const internalLocationId = locationCode
    ? (
        await pool.query<{ location_id: string }>(
          `
            SELECT emplacement.location_id::text AS location_id
            FROM public.emplacements emplacement
            JOIN public.magasins magasin ON magasin.id = emplacement.magasin_id
            WHERE COALESCE(magasin.code, magasin.code_magasin) = 'NEW-PF'
              AND magasin.is_active AND emplacement.allow_inbound AND NOT emplacement.is_scrap
              AND emplacement.code = $1
              AND emplacement.is_active = true
              AND emplacement.location_id IS NOT NULL
            LIMIT 1
          `,
          [locationCode]
        )
      ).rows[0]?.location_id ?? null
    : null;
  const defaultLocationId = ofRow.order_type === "INTERNE" ? internalLocationId : configuredDefaultLocationId;
  const laneRouting = await readStockLaneRoutingTx(pool);
  const finishedGoodsLocationId = laneRouting.routing_active
    ? laneRouting.destinations.find(destination => destination.lane === "FREE")?.location_id ?? null : null;

  const commercial = ofRow.commande_ligne_id !== null && Number(ofRow.quantite_bonne) < Number(ofRow.quantite_lancee)
    ? await readOfDocumentCommercial(pool, ofId) : null;
  const finalOutputCoverage = commercial?.scope === "CUSTOMER" ? {
    demand: commercial.quantity.quantiteDemandee,
    already_covered: commercial.quantity.quantiteLivree + commercial.quantity.stockReserve + commercial.quantity.couvertAutresOf,
    delivered_or_reserved: commercial.quantity.quantiteLivree + commercial.quantity.stockReserve,
  } : null;
  const assemblyTargets = await readReceiptAssemblyTargets(pool, ofId);
  const magasinsRes = await pool.query<{ id: string; code: string; name: string; is_active: boolean }>(
    `
      SELECT
        m.id::text AS id,
        m.code,
        m.name,
        m.is_active
      FROM public.magasins m
      WHERE m.is_active = true
      ORDER BY m.name ASC, m.code ASC
    `
  );

  const emplacementsRes = await pool.query<{ id: number; magasin_id: string; code: string; name: string | null; location_id: string }>(
    `
      SELECT
        e.id::bigint AS id,
        e.magasin_id::text AS magasin_id,
        e.code,
        e.name,
        e.location_id::text AS location_id
      FROM public.emplacements e
      JOIN public.magasins m ON m.id = e.magasin_id
      WHERE e.is_active = true
        AND m.is_active = true
        AND e.location_id IS NOT NULL
      ORDER BY e.magasin_id ASC, e.code ASC
    `
  );

  return {
    of: {
      id: ofId,
      numero: ofRow.numero,
      piece_technique_id: ofRow.piece_technique_id,
      piece_code: ofRow.piece_code,
      piece_designation: ofRow.piece_designation,
      quantite_lancee: Number(ofRow.quantite_lancee),
      quantite_bonne: Number(ofRow.quantite_bonne),
      statut: ofRow.statut,
      updated_at: ofRow.updated_at,
      affaire_id: ofRow.affaire_id === null ? null : Number(ofRow.affaire_id),
      commande_id: ofRow.commande_id === null ? null : Number(ofRow.commande_id),
      commande_ligne_id: ofRow.commande_ligne_id === null ? null : Number(ofRow.commande_ligne_id),
      order_type: ofRow.order_type,
      client_code: ofRow.own_product ? null : ofRow.client_code,
      internal_location_code: locationCode,
    },
    article_id: article.id,
    unite: article.unite,
    received_qty_ok: receivedQty,
    qty_ok_receivable: qtyOkReceivable,
    ...(assemblyIssue ? {assembly_issue_blocker:assemblyIssue} : {}),
    default_location_id: defaultLocationId,
    packaging_policy: readPackagingPolicy(ofRow.packaging_policy),
    delivery_affairs: await readOfDeliveryAffairs(pool, ofId),
    finished_goods_location_id: finishedGoodsLocationId,
    final_output_coverage: finalOutputCoverage,
    assembly_targets: assemblyTargets,
    stock_destinations: laneRouting.routing_active ? laneRouting.destinations.map(destination => ({
      lane: destination.lane, label: `${destination.magasin_code} · ${destination.emplacement_code}`,
    })) : [],
    output_lots: outputLotsRes.rows.map((r) => ({
      lot_id: r.lot_id,
      lot_code: r.lot_code,
      lot_status: r.lot_status,
      qty_ok: Number(r.qty_ok),
      qty_scrap: Number(r.qty_scrap),
      qty_rework: Number(r.qty_rework),
      updated_at: r.updated_at,
    })),
    existing_lots: existingLotsRes.rows.map((r) => ({
      lot_id: r.lot_id,
      lot_code: r.lot_code,
      lot_status: r.lot_status,
      qty_on_hand: Number(r.qty_on_hand),
      updated_at: r.updated_at,
    })),
    locations: {
      magasins: magasinsRes.rows.map((m) => ({ id: m.id, code: m.code, name: m.name, is_active: m.is_active })),
      emplacements: emplacementsRes.rows.map((e) => ({
        id: Number(e.id),
        magasin_id: e.magasin_id,
        code: e.code,
        name: e.name,
        location_id: e.location_id,
      })),
    },
  };
}

export async function repoGetOfTraceability(params: { of_id: number }): Promise<OfTraceability> {
  const outputLotsRes = await pool.query<{
    lot_id: string;
    lot_code: string;
    lot_status: string;
    qty_ok: number;
    qty_scrap: number;
    qty_rework: number;
    updated_at: string;
  }>(
    `
      SELECT
        ool.lot_id::text AS lot_id,
        l.lot_code,
        l.lot_status,
        ool.qty_ok::float8 AS qty_ok,
        ool.qty_scrap::float8 AS qty_scrap,
        ool.qty_rework::float8 AS qty_rework,
        ool.updated_at::text AS updated_at
      FROM public.of_output_lots ool
      JOIN public.lots l ON l.id = ool.lot_id
      WHERE ool.of_id = $1::bigint
      ORDER BY ool.updated_at DESC, ool.id DESC
    `,
    [params.of_id]
  );

  const receiptsRes = await pool.query<{
    receipt_id: string | null;
    stock_movement_id: string;
    has_label_batches: boolean;
    unit: string | null;
    movement_no: string | null;
    status: string;
    posted_at: string | null;
    qty: number;
    qty_scrap: number;
    qty_rework: number;
    quality_status: string | null;
    reservation_id: string | null;
    non_conformity_id: string | null;
    lot_id: string | null;
    lot_code: string | null;
    magasin_id: string | null;
    magasin_code: string | null;
    magasin_name: string | null;
    emplacement_id: number | null;
    emplacement_code: string | null;
    location_id: string | null;
  }>(
    `
      SELECT
        r.id::text AS receipt_id,
        m.id::text AS stock_movement_id,
        COALESCE(r.of_id=$2::bigint AND r.lot_id=ml.lot_id AND r.quality_status IN ('LIBERE','QUARANTAINE')
          AND l.lot_status::text=r.quality_status::text AND m.status='POSTED'
          AND ml.article_id=l.article_id AND ml.qty=r.qty_ok AND m.qty=r.qty_ok
          AND ${receiptStillIntactSql("m", "l")}
          AND NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
          AND jsonb_typeof(r.result_payload->'label_batches')='array'
          AND r.result_payload->'label_batches' <> '[]'::jsonb, false) AS has_label_batches,
        m.movement_no,
        m.status,
        m.posted_at::text AS posted_at,
        m.qty::float8 AS qty,
        NULLIF(TRIM(ml.unite::text), '') AS unit,
        COALESCE(r.qty_scrap, 0)::float8 AS qty_scrap,
        COALESCE(r.qty_rework, 0)::float8 AS qty_rework,
        r.quality_status,
        r.reservation_id::text AS reservation_id,
        r.non_conformity_id::text AS non_conformity_id,
        ml.lot_id::text AS lot_id,
        l.lot_code,
        ml.dst_magasin_id::text AS magasin_id,
        mag.code AS magasin_code,
        mag.name AS magasin_name,
        ml.dst_emplacement_id::bigint AS emplacement_id,
        e.code AS emplacement_code,
        e.location_id::text AS location_id
      FROM public.stock_movements m
      LEFT JOIN public.of_receipts r ON r.stock_movement_id = m.id
      JOIN public.stock_movement_lines ml ON ml.movement_id = m.id
      LEFT JOIN public.lots l ON l.id = ml.lot_id
      LEFT JOIN public.emplacements e ON e.id = ml.dst_emplacement_id
      LEFT JOIN public.magasins mag ON mag.id = ml.dst_magasin_id
      WHERE m.source_document_type = 'OF'
        AND m.source_document_id = $1
        AND m.movement_type = 'IN'::public.movement_type
      ORDER BY m.posted_at DESC NULLS LAST, m.effective_at DESC, m.id DESC
      LIMIT 200
    `,
    [String(params.of_id), params.of_id]
  );

  return {
    output_lots: outputLotsRes.rows.map((r) => ({
      lot_id: r.lot_id,
      lot_code: r.lot_code,
      lot_status: r.lot_status,
      qty_ok: Number(r.qty_ok),
      qty_scrap: Number(r.qty_scrap),
      qty_rework: Number(r.qty_rework),
      updated_at: r.updated_at,
    })),
    receipts: receiptsRes.rows.map((r) => ({
      receipt_id: r.receipt_id,
      stock_movement_id: r.stock_movement_id,
      has_label_batches: r.has_label_batches,
      unit: r.unit,
      movement_no: r.movement_no,
      status: r.status,
      posted_at: r.posted_at,
      qty: Number(r.qty),
      qty_scrap: Number(r.qty_scrap),
      qty_rework: Number(r.qty_rework),
      quality_status: r.quality_status,
      reservation_id: r.reservation_id,
      non_conformity_id: r.non_conformity_id,
      lot_id: r.lot_id,
      lot_code: r.lot_code,
      magasin_id: r.magasin_id,
      magasin_code: r.magasin_code,
      magasin_name: r.magasin_name,
      emplacement_id: r.emplacement_id !== null ? Number(r.emplacement_id) : null,
      emplacement_code: r.emplacement_code,
      location_id: r.location_id,
    })),
  };
}

export async function readReceiptAssemblyTargets(tx: Pick<import("pg").PoolClient,"query">, ofId: number) {
  // Use the same evidence for the proposed destination and the actual hold.
  return (await tx.query<OfReceiptContext["assembly_targets"][number]>(`
    SELECT parent.id::int AS of_id, parent.numero AS number, parent.date_fin_prevue::text AS due_date,
      sum(greatest(0, requirement.required_qty - COALESCE(coverage.reserved, 0)))::float8 AS remaining_quantity
    FROM public.of_component_requirements requirement
    JOIN public.ordres_fabrication parent ON parent.id = requirement.consuming_of_id
    LEFT JOIN LATERAL (${componentCoverage}) coverage ON true
    WHERE requirement.component_of_id IN (${componentSourceIds}) AND requirement.status IN ('OPEN', 'COVERED')
    GROUP BY parent.id, parent.numero, parent.date_fin_prevue
    ORDER BY min(requirement.created_at), parent.id`, [ofId])).rows;
}
