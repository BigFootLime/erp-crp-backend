import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import { effectivePreparationVersionSql } from "../../production/repository/effective-preparation-version.sql";
import {
  createMaterialDraftsTx,
  insertAuditLog,
  type AuditContext,
  type MaterialDraftLine,
} from "./commande-fournisseur.repository";
import type { MaterialPurchasingPage } from "../validators/material-purchasing.validators";

export type MaterialPurchaseNeedInput = Omit<MaterialDraftLine, "supplierId" | "ofId" | "subcontract" | "allocations" | "type"> & {
  supplierId: string | null;
  ofId: number;
  section?: string;
  sourceBarLengthMm?: number | null;
  catalogueVersion?: string | null;
  usablePerBar?: number | null;
  ofQuantityAtSelection?: number;
  technicalVersion?: string | null;
  selectionSource?: "CUT_PLAN" | "MATERIAL_CONFIRMATION" | "PLANNING";
};

export type MaterialPurchaseNeedRow = {
  id: string;
  status: "OPEN" | "RFQ" | "ORDERED" | "WITHDRAWN";
  orderId: string | null;
  articleCode: string;
  ofNumber: string;
  currentOfQuantity: number;
  snapshot: MaterialPurchaseNeedInput;
  rfqId: string | null;
  updatedAt: string;
};

const needColumns = `b.id::text, b.status, b.order_id::text AS "orderId", a.code AS "articleCode", o.numero AS "ofNumber", o.quantite_lancee::float8 AS "currentOfQuantity",
  b.snapshot, b.updated_at::text AS "updatedAt",
  (SELECT r.id::text FROM public.material_rfq_lines l
    JOIN public.material_rfqs r ON r.id=l.rfq_id WHERE l.need_id=b.id
    ORDER BY r.created_at DESC,r.id DESC LIMIT 1) AS "rfqId"`;
const needTables = `FROM public.material_purchase_needs b
  JOIN public.articles a ON a.id=b.article_id JOIN public.ordres_fabrication o ON o.id=b.of_id`;

export function materialPurchaseSection(dimensions: Record<string, number>, fallback: string): string {
  const diameter = dimensions.diametre_mm;
  if (diameter) return `Ø ${diameter} mm`;
  const width = dimensions.largeur_mm;
  const height = dimensions.hauteur_mm ?? dimensions.epaisseur_mm;
  return width && height ? `${width} × ${height} mm` :
    Object.entries(dimensions).filter(([key]) => key !== "longueur_mm")
      .map(([key, value]) => `${key.replace(/_mm$/, "")} ${value} mm`).join(" × ") || fallback;
}

function purchaseNeedDto({ snapshot, ...row }: MaterialPurchaseNeedRow) {
  const {
    needId, ofId, articleId, designation, unit, stockUnit, quantity, assigned, due, supplierId, sourceBarLengthMm, section,
  } = snapshot;
  return {
    ...row, quantityReduced: snapshot.ofQuantityAtSelection !== undefined && row.currentOfQuantity < snapshot.ofQuantityAtSelection,
    needId, ofId, articleId, designation, unit, stockUnit: stockUnit ?? unit, quantity, assigned, due, supplierId,
    sourceBarLengthMm: sourceBarLengthMm ?? null, section: section ?? designation,
  };
}

export async function listMaterialPurchaseNeeds({ page, limit }: MaterialPurchasingPage) {
  const { rows } = await pool.query<MaterialPurchaseNeedRow>(
    `SELECT ${needColumns} ${needTables}
     ORDER BY CASE b.status WHEN 'OPEN' THEN 0 WHEN 'RFQ' THEN 1 ELSE 2 END,b.updated_at DESC,b.id
     LIMIT $1 OFFSET $2`, [limit + 1, (page - 1) * limit],
  );
  return { needs: rows.slice(0, limit).map(purchaseNeedDto), hasMore: rows.length > limit };
}

export async function readActiveMaterialPurchaseNeedsTx(tx: Pick<PoolClient, "query">, ofId: number) {
  const { rows } = await tx.query<MaterialPurchaseNeedRow>(
    `SELECT ${needColumns} ${needTables} WHERE b.of_id=$1 AND b.status IN ('OPEN','RFQ') ORDER BY b.id`,
    [ofId],
  );
  return rows;
}

/** Caller owns the OF write lock and its transaction, including coverage and planning changes. */
export async function saveMaterialPurchaseNeedTx(
  tx: PoolClient, line: MaterialPurchaseNeedInput, audit: Pick<AuditContext, "user_id">,
): Promise<string> {
  const converted = line.quantity * (line.usablePerBar ?? line.coefficient ?? 1);
  if (!Number.isFinite(converted) || converted <= 0 || !Number.isFinite(line.assigned) ||
    line.assigned < 0 || line.assigned - converted > 0.0005) {
    throw new HttpError(422, "MATERIAL_NEED_QUANTITY_INVALID", "Vérifiez la quantité et l’unité du besoin matière.");
  }

  const { rows: [previous] } = await tx.query<Pick<MaterialPurchaseNeedRow, "id" | "status" | "snapshot">>(
    `SELECT id::text,status,snapshot FROM public.material_purchase_needs
      WHERE of_id=$1 AND source_ref=$2::uuid AND status IN ('OPEN','RFQ') FOR UPDATE`,
    [line.ofId, line.sourceRef],
  );
  if (previous?.status === "RFQ") {
    const frozen = previous.snapshot;
    if (line.selectionSource === "CUT_PLAN" && (frozen.articleId !== line.articleId || frozen.unit !== line.unit ||
      frozen.quantity !== line.quantity || frozen.sourceBarLengthMm !== line.sourceBarLengthMm || frozen.assigned !== line.assigned ||
      frozen.usablePerBar !== line.usablePerBar)) {
      throw new HttpError(409, "MATERIAL_NEED_ALREADY_CONSULTED",
        "Un appel d’offres est déjà en cours pour ce besoin. Clôturez-le avant de modifier la quantité à approvisionner.");
    }
    return previous.id;
  }

  if (previous?.snapshot.selectionSource === "CUT_PLAN" && line.selectionSource !== "CUT_PLAN" &&
      previous.snapshot.articleId === line.articleId && previous.snapshot.technicalVersion === line.technicalVersion) {
    const frozen = previous.snapshot;
    line = { ...frozen, needId: line.needId ?? frozen.needId, due: line.due ?? frozen.due };
  }
  const { rows: [result] } = await tx.query<{ id: string }>(
    `INSERT INTO public.material_purchase_needs(need_id, of_id, source_ref, article_id, supplier_id, snapshot, created_by, updated_by)
     VALUES($1::uuid,$2,$3::uuid,$4::uuid,$5::uuid,$6::jsonb,$7,$7)
     ON CONFLICT (of_id,source_ref) WHERE status IN ('OPEN','RFQ') DO UPDATE SET
       need_id=EXCLUDED.need_id, article_id=EXCLUDED.article_id, supplier_id=EXCLUDED.supplier_id,
       snapshot=EXCLUDED.snapshot,updated_at=now(),updated_by=EXCLUDED.updated_by
     WHERE material_purchase_needs.status='OPEN' RETURNING id::text`,
    [line.needId, line.ofId, line.sourceRef, line.articleId, line.supplierId, JSON.stringify(line), audit.user_id],
  );
  if (!result) throw new HttpError(409, "MATERIAL_NEED_CHANGED", "Le besoin matière a changé. Actualisez la préparation.");
  return result.id;
}

export async function saveMaterialPurchaseNeedsTx(
  tx: PoolClient, lines: MaterialPurchaseNeedInput[], audit: Pick<AuditContext, "user_id">,
) {
  const ids: string[] = [];
  for (const line of lines) ids.push(await saveMaterialPurchaseNeedTx(tx, line, audit));
  return ids;
}

/** Resolve commerce-origin orders recorded before the OF had a canonical material need. */
export async function readMaterialPurchaseOrderIdsTx(
  tx: Pick<PoolClient, "query">, ofId: number, sourceRef: string, version: string,
) {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT DISTINCT order_id::text AS id FROM public.material_purchase_needs
      WHERE of_id=$1 AND source_ref=$2::uuid AND snapshot->>'technicalVersion'=$3 AND order_id IS NOT NULL`,
    [ofId, sourceRef, version],
  );
  return rows.map(row => row.id);
}

/** Lock OFs before needs, following the preparation lock order. */
export async function lockMaterialPurchaseNeedOfsTx(tx: PoolClient, ids: string[]) {
  await tx.query(`SELECT o.id FROM public.ordres_fabrication o WHERE o.id IN
    (SELECT b.of_id FROM public.material_purchase_needs b WHERE b.id=ANY($1::uuid[]))
    ORDER BY o.id FOR UPDATE`, [ids]);
}

export async function lockMaterialPurchaseNeedsTx(tx: PoolClient, ids: string[]) {
  const { rows } = await tx.query<MaterialPurchaseNeedRow & {
    ofStatus: string; version: string | null; superseded: boolean; effectiveNeedId: string | null;
  }>(
    `SELECT ${needColumns},o.statut::text AS "ofStatus",${effectivePreparationVersionSql("o")}::text AS version,
      EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.id=b.need_id AND n.superseded_at IS NOT NULL) AS superseded,
      COALESCE(b.need_id,(SELECT n.id FROM public.of_material_needs n WHERE n.of_id=b.of_id AND n.source_ref=b.source_ref::text
        AND n.article_id=b.article_id AND n.unit=COALESCE(b.snapshot->>'stockUnit',b.snapshot->>'unit')
        AND n.technical_version_id=${effectivePreparationVersionSql("o")} AND n.superseded_at IS NULL
        AND n.need_kind='MATIERE' ORDER BY n.created_at DESC,n.id LIMIT 1))::text AS "effectiveNeedId"
      ${needTables} WHERE b.id=ANY($1::uuid[]) ORDER BY b.id FOR UPDATE OF b`, [ids],
  );
  if (rows.length !== ids.length) {
    throw new HttpError(404, "MATERIAL_NEED_NOT_FOUND", "Un besoin matière n’existe plus.");
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  return ids.map(id => byId.get(id)!);
}

export async function assertPurchaseNeedsCurrent(tx: PoolClient, rows: Awaited<ReturnType<typeof lockMaterialPurchaseNeedsTx>>, status: "OPEN" | "RFQ") {
  if (rows.some(row => row.status !== status || row.superseded ||
    row.snapshot.technicalVersion && row.snapshot.technicalVersion !== row.version ||
    ["ANNULE", "TERMINE", "CLOTURE"].includes(row.ofStatus))) {
    throw new HttpError(409, "MATERIAL_NEED_CHANGED",
      "Un besoin est déjà traité ou sa version d’OF a changé. Actualisez les besoins avant de continuer.");
  }
  const reduced = rows.filter(row => row.snapshot.ofQuantityAtSelection !== undefined &&
    row.currentOfQuantity < row.snapshot.ofQuantityAtSelection);
  if (!reduced.length) return;
  const { readMaterialTx } = await import("../../production/repository/of-material.repository");
  for (const ofId of new Set(reduced.map(row => row.snapshot.ofId))) {
    const current = await readMaterialTx(tx, ofId, "launch-quantity");
    for (const row of reduced.filter(item => item.snapshot.ofId === ofId)) {
      const need = current.needs.find(item => item.key === row.snapshot.sourceRef);
      if (!need || row.snapshot.assigned - need.missing > 0.0005) {
        throw new HttpError(409, "MATERIAL_NEED_EXCEEDS_DEMAND",
          "La quantité de l’OF a diminué. Réexaminez le besoin matière avant de commander. Si un appel est ouvert, annulez-le pour ajuster le besoin.");
      }
    }
  }
}

export function materialNeedToOrderLine(
  need: MaterialPurchaseNeedInput, supplierId: string, offer?: {
    quantity: number; price: number; delay: number; supplierReference: string; deliveryDate: string; due: string | null; currency: string;
  },
): MaterialDraftLine {
  const sameSupplier = supplierId === need.supplierId;
  const ordered = offer?.quantity ?? need.quantity;
  const assigned = Math.min(need.assigned, Math.floor(ordered * (need.usablePerBar ?? need.coefficient ?? 1) * 1000 + 1e-8) / 1000);
  return {
    ...need, supplierId, quantity: ordered, assigned, type: "MATIERE",
    currency: offer?.currency ?? (sameSupplier ? need.currency : "EUR"),
    price: offer?.price ?? (sameSupplier ? need.price : null),
    due: offer ? offer.due : need.due,
    deliveryDate: offer?.deliveryDate ?? null,
    delay: offer?.delay ?? (sameSupplier ? need.delay : null),
    supplierReference: offer ? offer.supplierReference || null : (sameSupplier ? need.supplierReference : null),
    catalogueId: !offer && sameSupplier ? need.catalogueId : null,
    applyCataloguePricing: !offer && sameSupplier && !!need.applyCataloguePricing,
    allocations: assigned > 0 ? [{ needId: need.needId, sourceRef: need.sourceRef, ofId: need.ofId, assigned }] : [],
  };
}

// An open need can outlive the offer reviewed on the OF. Never mix a new price
// with an old lead time or reference. A different supplier or an RFQ has its own terms.
async function assertConfirmedOfferCurrent(tx: PoolClient, need: MaterialPurchaseNeedInput, line: MaterialDraftLine) {
  if (!line.catalogueId || !need.catalogueVersion || (need.selectionSource !== "MATERIAL_CONFIRMATION" && need.selectionSource !== "PLANNING")) return;
  const offer = await tx.query(
    `SELECT id FROM public.fournisseur_catalogue
      WHERE id = $1::uuid AND fournisseur_id = $2::uuid AND article_id = $3::uuid
        AND updated_at = $4::timestamptz AND actif AND (valid_from IS NULL OR valid_from <= CURRENT_DATE)
        AND (valid_to IS NULL OR valid_to >= CURRENT_DATE)
      FOR SHARE`,
    [line.catalogueId, line.supplierId, line.articleId, need.catalogueVersion],
  );
  if (!offer.rows.length) throw new HttpError(409, "MATERIAL_OFFER_CHANGED",
    "La condition fournisseur a changé ou a expiré. Actualisez le besoin matière de l’OF avant de commander.");
}

async function priceDirectCutPlanLineTx(
  tx: PoolClient, need: MaterialPurchaseNeedInput, line: MaterialDraftLine,
): Promise<MaterialDraftLine> {
  const length = need.sourceBarLengthMm;
  if (need.selectionSource !== "CUT_PLAN" || line.price !== null ||
      !/^barres?$/i.test(line.unit.trim()) || line.stockUnit !== "mm" ||
      !length || !Number.isFinite(length) || length <= 0 || line.coefficient !== length ||
      !Number.isInteger(line.quantity) || line.quantity <= 0) {
    return line;
  }

  const { rows: [offer] } = await tx.query<{
    id: string; unit: string; currency: string; reference: string | null; delay: number | null;
  }>(
    `SELECT id::text,unite AS unit,devise AS currency,reference_fournisseur AS reference,delai_jours AS delay
      FROM public.fournisseur_catalogue
      WHERE fournisseur_id=$1::uuid AND article_id=$2::uuid AND type='MATIERE' AND actif
        AND lower(btrim(unite)) IN ('barre','barres') AND unite_stock='mm' AND coef_conversion=$3
        AND prix_unitaire IS NOT NULL AND COALESCE(prix_multiple,1)=1 AND COALESCE(pricing_basis,'NONE')='NONE'
        AND (valid_from IS NULL OR valid_from<=CURRENT_DATE) AND (valid_to IS NULL OR valid_to>=CURRENT_DATE)
      ORDER BY updated_at DESC,id LIMIT 1 FOR SHARE`,
    [line.supplierId, line.articleId, length],
  );
  if (!offer) return line;

  // Prepare the same price snapshot as a catalogue line added manually to the draft.
  return {
    ...line, catalogueId: offer.id, unit: offer.unit, currency: offer.currency,
    supplierReference: offer.reference, delay: offer.delay, applyCataloguePricing: true,
  };
}

export async function orderMaterialPurchaseNeeds(ids: string[], supplierId: string, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await lockMaterialPurchaseNeedOfsTx(tx, ids);
    const needs = await lockMaterialPurchaseNeedsTx(tx, ids);
    const orderedIds = [...new Set(needs.map(need => need.orderId))];
    if (orderedIds.length === 1 && orderedIds[0] && needs.every(need => need.status === "ORDERED")) {
      const { rows: [order] } = await tx.query<{ id: string; code: string }>(
        "SELECT id::text,code FROM public.commande_fournisseur WHERE id=$1::uuid AND fournisseur_id=$2::uuid",
        [orderedIds[0], supplierId],
      );
      if (order) return { commands: [order] };
    }
    await assertPurchaseNeedsCurrent(tx, needs, "OPEN");
    const lines: MaterialDraftLine[] = [];
    for (const need of needs) {
      const snapshot = { ...need.snapshot, needId: need.effectiveNeedId };
      const line = materialNeedToOrderLine(snapshot, supplierId);
      await assertConfirmedOfferCurrent(tx, snapshot, line);
      lines.push(await priceDirectCutPlanLineTx(tx, snapshot, line));
    }
    if (new Set(lines.map(line => line.currency)).size > 1) {
      throw new HttpError(422, "MATERIAL_NEED_CURRENCIES_MIXED", "Traitez les besoins dans des commandes séparées par devise.");
    }
    const commands = await createMaterialDraftsTx(tx, lines, audit, { standalone: true });
    const [order] = commands;
    await tx.query(`UPDATE public.material_purchase_needs SET status='ORDERED',order_id=$2::uuid,updated_by=$3,updated_at=now()
      WHERE id=ANY($1::uuid[])`, [ids, order.id, audit.user_id]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.needs.ordered", entity_type: "commande_fournisseur",
      entity_id: order.id, details: { ids, supplierId } });
    return { commands };
  });
}

export async function withdrawMaterialPurchaseNeed(id: string, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await lockMaterialPurchaseNeedOfsTx(tx, [id]);
    const [need] = await lockMaterialPurchaseNeedsTx(tx, [id]);
    if (need.status === "WITHDRAWN") return;
    if (need.status !== "OPEN") {
      throw new HttpError(409, "MATERIAL_NEED_CHANGED", "Seul un besoin à traiter peut être retiré du tableau.");
    }
    await tx.query(`UPDATE public.material_purchase_needs SET status='WITHDRAWN',updated_by=$2,updated_at=now()
      WHERE id=$1::uuid`, [id, audit.user_id]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.need.withdrawn", entity_type: "material_purchase_need",
      entity_id: id, details: {} });
  });
}
