import pool from '../../../config/database';
import { readFrozenOfProfitabilityTx, readGammeProfitabilityTx } from '../../gammes/repository/gamme-profitability.repository';
import { isOfPrelaunch, type OfStatut } from '../domain/of-status';
import { describeCutLots } from '../domain/of-cut-plan';
import { cutReceiptEntitlements, readPostedCutReceipts } from './of-cut-plan-receipt.repository';
import { chooseLaunchBar, estimateLaunchBars } from '../domain/of-launch-bar';
import { materialWorkflowEnabled } from './of-dossier.repository';
import { readMaterialReservationAvailabilityTx } from './material-reservation-availability.repository';
import { readMaterialTx } from './of-material.repository';
import { loadPreparationOrder } from './production-preparation.repository';

type Material = Awaited<ReturnType<typeof readMaterialTx>>;
type Bar = ReturnType<typeof estimateLaunchBars>[number];

function planMaterialCapacity(material: Material, bars: Bar[]) {
  const { originsByLot, maximumLots, usedOrigins } = material.originPolicy;
  const origins = new Set(usedOrigins);
  const byLot = new Map<string, number>();
  for (const bar of bars) byLot.set(bar.lotId, (byLot.get(bar.lotId) ?? 0) + bar.quantity);
  let total = 0;
  for (const [lotId, quantity] of [...byLot].sort((a, b) => b[1] - a[1])) {
    const keys = originsByLot[lotId] ?? [];
    if (!keys.length || new Set([...origins, ...keys]).size > maximumLots) continue;
    keys.forEach(key => origins.add(key));
    total += quantity;
  }
  return total;
}

async function describeLaunchStock(tx: import("pg").PoolClient, material: Material, minimumQuantity: number, ofId: number) {
  const { originsByLot, maximumLots, usedOrigins, unresolvedOpeningOrigins } = material.originPolicy;
  const originsUnresolved = !!unresolvedOpeningOrigins?.length;
  const acceptsLot = (id: string) => {
    const origins = originsByLot[id] ?? [];
    return !originsUnresolved && origins.length > 0 && new Set([...usedOrigins, ...origins]).size <= maximumLots;
  };
  const pendingIds = new Map(material.needs.map(need => [need.key,
    cutReceiptEntitlements(ofId,need,Boolean(material.technicalVersion && material.technicalHash && !material.previousNeeds.length))]));
  const scopes = new Map([...pendingIds.values()].flatMap(({ purchaseNeedIds, scope }) =>
    scope ? purchaseNeedIds.map(id => [id,scope] as const) : []));
  const pending = await readPostedCutReceipts(tx, [...new Set([...pendingIds.values()].flatMap(item => item.purchaseNeedIds))], scopes);
  const availability = material.needs.some(need => need.reservations.some(r => r.replaceable))
    ? await readMaterialReservationAvailabilityTx(tx, material) : null;
  const needs = material.needs.map(need => {
    const needPendingIds = new Set(pendingIds.get(need.key)?.purchaseNeedIds);
    const rule = need.debitRule;
    const bars = estimateLaunchBars(need, acceptsLot);
    const quantitiesKnown = rule?.form === 'BAR' && rule.stockUnit.trim().toLowerCase() === 'mm' &&
      rule.piecesPerBlank !== undefined && rule.piecesPerBlank > 0;
    const gradeId = need.requirements.grade;
    const grade = material.references?.grades.find(reference => reference.id === gradeId)?.name ?? gradeId;
    const dimensions = need.requirements.dimensions;
    const section = Object.fromEntries(Object.entries(dimensions).filter(([key]) => key !== 'longueur_mm'));
    const physical = quantitiesKnown && !originsUnresolved ? planMaterialCapacity(material, bars) : null;
    return {
      key: need.key, articleCode: need.articleCode, articleId: need.articleId, designation: need.designation,
      form: rule?.form ?? (need.sourceBarLengthMm ? 'BAR' : null), grade, section,
      replaceableReservations: need.reservations.filter(r => r.replaceable && r.status === 'ACTIVE' && r.unexpired).map(r => ({
        id: r.id as string, batchId: r.stock_batch_id as string, quantityMm: Number(r.qty_reserved), lotCode: r.lot_code as string, sameBatchOnly: Boolean(r.receipt_bound),
        sameBatchUsable: availability?.get(need.key)?.reservations.get(r.id) === Number(r.qty_reserved),
      })),
      openPurchase:need.openPurchase,
      supplyMode: need.supplyMode,
      purchaseLengthMm: need.supplyMode==='PURCHASE' ? need.sourceBarLengthMm : null,
      missingStockQuantity: need.missing,
      coveredMm: need.usableReserved + need.consumed + need.receivedBlocked + need.expected,
      coverage: {
        reservedMm: need.usableReserved,
        consumedMm: need.consumed,
        expectedMm: need.expected,
        blockedMm: need.receivedBlocked,
      },
      lots: describeCutLots(need, acceptsLot).map(lot => {
        const receipts = pending.filter(row => row.lotId === lot.id && needPendingIds.has(row.purchaseNeedId));
        return { ...lot, receivedForNeedMm: receipts.length === 1 ? receipts[0].quantityMm : undefined };
      }),
      blankLengthMm: rule?.form === 'BAR' ? rule.unitsPerBlank * (rule.stockUnit.trim().toLowerCase() === 'm' ? 1000 : 1)
        : dimensions.longueur_mm ?? null,
      kerfMm: rule?.form === 'BAR' && rule.stockUnit.trim().toLowerCase() === 'mm' ? rule.kerfPerBlank : null,
      piecesPerBlank: rule?.piecesPerBlank ?? null, physical,
      confirmedBars: bars.length, concernsStockReview: need.candidates.some(candidate => candidate.geometryPending),
      bars,
    };
  });
  const assessed = needs.filter(need => need.form === 'BAR');
  // A repeated article can draw on the same bars for multiple operations.
  // Its per-need capacity is useful, but there is no common limit without an allocation.
  const independent = assessed.every(need => need.articleId !== null) &&
    new Set(assessed.map(need => need.articleId)).size === assessed.length;
  const combinedOrigins = new Set([...usedOrigins,
    ...assessed.flatMap(need => need.bars.flatMap(bar => originsByLot[bar.lotId] ?? []))]);
  const originsRequireReview = assessed.length > 1 && combinedOrigins.size > maximumLots;
  const physical = independent && !originsRequireReview && assessed.length && assessed.every(need => need.physical !== null)
    ? Math.min(...assessed.map(need => need.physical!)) : null;
  const bar = assessed.length === 1 && assessed[0].piecesPerBlank !== null
    ? chooseLaunchBar(assessed[0].bars, minimumQuantity) : null;
  return {
    stock: {
      version: material.version,
      physical,
      prudentFrom: physical === null ? null : Math.floor(physical * 0.8),
      prudentTo: physical === null ? null : Math.floor(physical * 0.9),
      independent,
      originsRequireReview: originsUnresolved || originsRequireReview,
      needs: needs.map(({ bars, articleId: _articleId, ...need }) => ({
        ...need,
        bars: bars.map(({ lotId: _lotId, ...bar }) => bar),
      })),
    },
    bar,
  };
}

export async function readOfLaunchQuantity(ofId: number, quantity?: number, summaryOnly = false, materialOnly = false) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const of = await loadPreparationOrder(tx, ofId);
    const detail = (await tx.query<{ good: number; version: string; locked: boolean }>(`
      SELECT o.quantite_bonne::float8 AS good, to_char(o.updated_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version, (c.ar_sent_at IS NOT NULL) AS locked
      FROM public.ordres_fabrication o LEFT JOIN public.commande_client c ON c.id=o.commande_id
      WHERE o.id=$1`, [ofId])).rows[0];
    const prelaunch = isOfPrelaunch(of.statut as OfStatut);
    const gamme = materialOnly || summaryOnly || of.technical_snapshot_sha256 ? undefined : (await tx.query<{ id: string }>(`
      SELECT g.id::text FROM public.gammes g
      WHERE g.piece_technique_version_id=$1::uuid AND (g.id=$2::uuid OR g.is_current)
      ORDER BY (g.id=$2::uuid) DESC NULLS LAST,g.created_at DESC,g.id LIMIT 1`,
    [of.version_id, of.technical_preparation?.selected_gamme_id ?? null])).rows[0];
    const target = quantity ?? of.quantite_lancee;
    const minimum = Math.max(of.quantite_lancee, detail.good);
    const economic = quantity === undefined ? { economicFrom: minimum } : undefined;
    const estimate = materialOnly || summaryOnly || target <= 0 ? null : of.technical_snapshot_sha256
      ? await readFrozenOfProfitabilityTx(tx, ofId, target, economic)
      : gamme ? await readGammeProfitabilityTx(tx, gamme.id, target, economic) : null;
    const stock = !summaryOnly && quantity === undefined && !['ANNULE','CLOTURE','TERMINE'].includes(of.statut) && await materialWorkflowEnabled(tx)
      ? await describeLaunchStock(tx, await readMaterialTx(tx, ofId, 'launch-quantity'), minimum, ofId)
      : null;
    await tx.query('COMMIT');
    const profit = estimate?.global.profit ?? null;
    return {
      ofId, numero: of.numero, currentQuantity: of.quantite_lancee, producedQuantity: detail.good,
      version: detail.version, editable: prelaunch && !detail.locked,
      quantity: target, economicQuantity: estimate?.economic_quantity ?? null,
      bar: stock?.bar ?? null, stock: stock?.stock ?? null,
      profitability: profit === null ? 'UNKNOWN' : profit < 0 ? 'LOSS' : profit === 0 ? 'BALANCED' : 'PROFITABLE',
    };
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally {
    tx.release();
  }
}
