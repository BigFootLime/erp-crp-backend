import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import { repoCreateStockReservation } from '../../stock/repository/stock-reservation.repository';
import {
  materialPurchaseSection,
  saveMaterialPurchaseNeedTx,
} from '../../commande-fournisseur/repository/material-purchasing.repository';
import { describeCutLots, type CutPlan } from '../domain/of-cut-plan';
import { cutReceiptEntitlements, readPostedCutReceipts } from './of-cut-plan-receipt.repository';
import { transferMaterialReceiptTx } from './of-material-receipts.repository';
import { barBlankStep, materialBalance, materialRequirementForPieces, quantity } from '../domain/of-material';
import { assertMaterialOriginLimit } from '../domain/of-material-policy';
import {
  readMaterialTx,
  saveMaterialConfigurationTx,
  linkUnassignedMaterialPurchasesTx,
} from './of-material.repository';
import { materialWorkflowEnabled } from './of-dossier.repository';
import { readOfComponentCoverageTx } from './of-component-coverage.repository';
import type { AuditContext } from './production.repository';

const changed = (message: string) => new HttpError(409, 'OF_CUT_PLAN_CHANGED', message);

/** Called with the OF row locked, before updating its quantity, in the same transaction. */
export async function saveCutPlanTx(
  tx: PoolClient,
  ofId: number,
  target: number,
  plan: CutPlan,
  audit: AuditContext,
) {
  if (!(await materialWorkflowEnabled(tx))) throw changed('Le parcours matière est désactivé.');
  const current = await readMaterialTx(tx, ofId, 'launch-quantity');
  if (current.version !== plan.version || !current.technicalVersion || current.previousNeeds.length)
    throw changed('La définition, les achats ou le stock ont changé. Relisez le plan de coupe.');
  if ((await readOfComponentCoverageTx(tx, ofId)).coveredByOfId)
    throw changed('Préparez la matière sur l’OF de regroupement.');
  const version = current.technicalVersion;
  const seenNeeds = new Set<string>();
  const seenBars = new Set<string>();
  for (const line of plan.lines) {
    const need = current.needs.find((item) => item.key === line.needKey);
    const rule = need?.debitRule;
    if (
      !need?.articleId ||
      !rule ||
      rule.form !== 'BAR' ||
      rule.stockUnit.toLowerCase() !== 'mm' ||
      !rule.piecesPerBlank ||
      !barBlankStep(need) ||
      seenNeeds.has(line.needKey) ||
      (!line.bars.length && !line.purchaseBars)
    )
      throw changed('Sélectionnez un besoin de barres avec une longueur de brut et un rendement définis.');
    seenNeeds.add(line.needKey);
    const step = barBlankStep(need);
    const required = materialRequirementForPieces(rule, target);
    let remaining = materialBalance({ ...need, required }).missing;
    const { purchaseNeedIds, scope } = cutReceiptEntitlements(ofId,need,Boolean(current.technicalHash));
    const scopes = new Map(scope ? purchaseNeedIds.map(id => [id,scope] as const) : []);
    const receipts = line.receiptLotId ? (await readPostedCutReceipts(tx, purchaseNeedIds, scopes))
      .filter(row => row.lotId === line.receiptLotId) : [];
    const receipt = receipts.length === 1 ? receipts[0] : undefined;
    if (line.receiptLotId && (!receipt || !line.bars.length || line.purchaseBars))
      throw changed('Cette réception ne peut plus être affectée. Relisez le plan de coupe.');
    if (receipt && receipt.quantityMm > quantity(Math.max(0, required - need.usableReserved - need.consumed)))
      throw changed('La réception dépasse les bruts restant à affecter à cet OF. Relisez la quantité avant de réserver.');
    const lots = describeCutLots(need, () => true);
    let needId = need.id;
    if (!needId && current.technicalHash && line.bars.length) {
      if (!need.operationId) throw changed('Rattachez la matière à une opération de découpe.');
      await saveMaterialConfigurationTx(
        tx,
        ofId,
        version,
        current.technicalHash,
        need,
        {
          operationId: need.operationId,
          requirements: need.requirements,
          supplyMode: need.supplyMode,
          debitRule: rule,
          allowPartial: need.allowPartial,
          supplierId: need.supplierId,
          destinationId: need.destinationId,
        },
        required,
        audit.user_id,
        false,
      );
      if (!receipt) await linkUnassignedMaterialPurchasesTx(tx, ofId, need.key, version, [], audit);
      needId = (
        await tx.query<{ id: string }>(
          `SELECT id FROM public.of_material_needs WHERE of_id=$1
        AND technical_version_id=$2 AND source_ref=$3 AND superseded_at IS NULL`,
          [ofId, version, need.key],
        )
      ).rows[0].id;
    }
    if (receipt) {
      if (!needId) throw changed('Validez la préparation de cet OF avant d’affecter une barre reçue.');
      const orderId = need.promises.find(promise => String(promise.id) === receipt.purchaseNeedId)?.command_id;
      if (!orderId) throw changed('La commande liée à cette réception a changé. Relisez le plan de coupe.');
      await linkUnassignedMaterialPurchasesTx(tx, ofId, need.key, version, [orderId], audit, [receipt.purchaseNeedId]);
    }
    const allocations = new Map<string, { barId: string; expectedVersion: number; quantityMm: number }[]>();
    for (const selected of line.bars) {
      const lot = lots.find((item) => item.bars.some((bar) => bar.id === selected.barId));
      const bar = lot?.bars.find((item) => item.id === selected.barId);
      const mm = (selected.blanks * step) / 1000;
      if (
        !lot ||
        !bar ||
        lot.blockers.length ||
        seenBars.has(bar.id) ||
        mm > bar.freeMm ||
        (receipt ? lot.id !== receipt.lotId : mm > (Math.ceil(Math.round(remaining * 1000) / step) * step) / 1000)
      )
        throw changed('Une barre sélectionnée est indisponible ou dépasse la quantité à couvrir.');
      assertMaterialOriginLimit(current.originPolicy, [lot.id]);
      seenBars.add(bar.id);
      remaining = quantity(Math.max(0, remaining - mm));
      const group = allocations.get(lot.batchId) ?? [];
      group.push({ barId: bar.id, expectedVersion: bar.version, quantityMm: mm });
      allocations.set(lot.batchId, group);
    }
    for (const [batchId, barAllocations] of [...allocations].sort(([a], [b]) => a.localeCompare(b))) {
      const candidate = need.candidates.find((item) => item.lot.batchId === batchId)!;
      const qty = quantity(barAllocations.reduce((sum, item) => sum + item.quantityMm, 0));
      if (qty > candidate.available)
        throw changed('Le cumul des barres dépasse la quantité libérée sur ce lot.');
      if (receipt) {
        const transfers = await transferMaterialReceiptTx(tx, receipt.receiptId, audit, receipt.portionId ?? undefined, {
          purchaseNeedId: receipt.purchaseNeedId, ofId, needId: needId!, lotId: receipt.lotId, bars: barAllocations,
        });
        if (transfers.length !== 1) throw changed('La réception ne couvre plus ce besoin. Actualisez le plan de coupe.');
        continue;
      }
      await repoCreateStockReservation(
        {
          article_id: need.articleId,
          magasin_id: candidate.lot.magasinId,
          emplacement_id: candidate.lot.emplacementId,
          lot_id: candidate.lot.id,
          qty,
          barAllocations,
          source: { source_type: 'OF', of_id: ofId },
          reason: `Coupe ${current.number} · ${need.designation}`,
        },
        audit,
        `${plan.requestId}:${need.key}:${batchId}`,
        tx,
        needId ?? undefined,
        needId ? undefined : { sourceRef: need.key, technicalVersion: version },
      );
    }
    if (receipt) continue;
    if (!line.purchaseBars) {
      if (need.openPurchase && need.openPurchase.assigned > remaining)
        throw changed(
          'La sélection recouvre un besoin d’achat déjà ouvert. Ajustez ou retirez ce besoin dans Commerce fournisseur.',
        );
      continue;
    }
    const length = need.sourceBarLengthMm;
    if (need.supplyMode !== 'PURCHASE' || !length || Math.floor((length * 1000) / step) < 1 || remaining <= 0)
      throw changed('Vérifiez la longueur des barres à approvisionner et le manque de cet OF.');
    const capacity = (Math.floor(Math.round(length * 1000) / step) * step) / 1000;
    const assigned = quantity(Math.min(remaining, line.purchaseBars * capacity));
    await saveMaterialPurchaseNeedTx(
      tx,
      {
        needId,
        sourceRef: need.key,
        ofId,
        articleId: need.articleId,
        designation: need.designation,
        supplierId: need.supplierId,
        currency: need.currency,
        destinationId: need.destinationId,
        unit: 'barre',
        stockUnit: 'mm',
        coefficient: length,
        quantity: line.purchaseBars,
        assigned,
        price: null,
        due: current.operations.find((op) => op.id === need.operationId)?.start?.slice(0, 10) ?? null,
        operation: need.operationLabel ?? 'Découpe',
        sourceBarLengthMm: length,
        usablePerBar: capacity,
        section: materialPurchaseSection(need.requirements.dimensions, need.designation),
        selectionSource: 'CUT_PLAN',
        ofQuantityAtSelection: target,
        technicalVersion: version,
        requirements: [
          need.requirements.grade,
          need.requirements.condition,
          ...need.requirements.certificates,
          ...need.requirements.manualChecks,
        ].filter((value): value is string => !!value),
      },
      audit,
    );
  }
}
