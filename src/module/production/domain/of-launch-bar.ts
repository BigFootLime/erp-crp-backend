import { barBlankStep, materialRequirementForPieces, type MaterialNeed } from './of-material';
import { MATERIAL_BAR_REUSABLE_MIN_MM } from '../../stock/domain/material-bars';

type CuttingNeed = MaterialNeed & {
  designation: string;
  candidates: ReadonlyArray<{
    lot: { id: string; code: string; batchId: string; qualityAvailable?: number; stockLevelId?: string; levelAvailable?: number };
    available: number;
    reasons: readonly string[];
  }>;
};
type BarCutting = {
  quantity: number; blanks: number; barCode: string; lotCode: string; material: string; lengthMm: number;
  freeMm: number; remainderMm: number; reusable: boolean; whole: boolean; lotId: string;
};

export function estimateLaunchBars(need: CuttingNeed, acceptsLot: (id: string) => boolean) {
  const rule = need.debitRule;
  const step = barBlankStep(need);
  if (rule?.form !== 'BAR' || rule.stockUnit.trim().toLowerCase() !== 'mm' || !step) return [];

  const milli = (value: number) => Math.round(value * 1000);
  const byLot = new Map<string, number>();
  const byLevel = new Map<string, number>();
  const options: BarCutting[] = [];
  for (const { lot, available, reasons } of need.candidates) {
    const inventory = need.barInventories?.[lot.batchId];
    if (reasons.length || inventory?.status !== 'CONFIRMED' || !acceptsLot(lot.id)) continue;
    let batchFree = milli(available);
    const heldByBar = new Map<string, number>();
    for (const hold of inventory.holds)
      heldByBar.set(hold.barId, (heldByBar.get(hold.barId) ?? 0) + milli(hold.remainingMm));

    for (const bar of inventory.bars) {
      const length = milli(bar.lengthMm);
      const held = heldByBar.get(bar.id) ?? 0;
      const depreciated = milli(bar.depreciatedMm ?? 0);
      const lotFree = byLot.get(lot.id) ?? milli(lot.qualityAvailable ?? available);
      const levelFree = lot.stockLevelId !== undefined
        ? byLevel.get(lot.stockLevelId) ?? milli(lot.levelAvailable ?? available) : Infinity;
      const usable = Math.max(0, Math.min(length - held - depreciated, batchFree, lotFree, levelFree));
      if (!usable) continue;

      const blanks = Math.floor(usable / step);
      const quantity = Math.floor(blanks * (rule.piecesPerBlank ?? 1) + 1e-9);
      if (!Number.isSafeInteger(quantity) || quantity < 0) continue;
      const used = quantity > 0 ? milli(materialRequirementForPieces(rule, quantity)) : 0;
      if (used > usable) continue;
      const remainder = usable - used;
      options.push({
        quantity, blanks, barCode: bar.code ?? lot.code, lotCode: lot.code, material: need.designation, lotId: lot.id,
        lengthMm: length / 1000, freeMm: usable / 1000, remainderMm: remainder / 1000,
        reusable: remainder >= MATERIAL_BAR_REUSABLE_MIN_MM * 1000,
        whole: held === 0 && depreciated === 0 && usable === length,
      });
      // Canonical free stock is shared by all bars of a batch, lot and location.
      batchFree -= blanks * step;
      byLot.set(lot.id, lotFree - blanks * step);
      if (lot.stockLevelId !== undefined) byLevel.set(lot.stockLevelId, levelFree - blanks * step);
    }
  }
  return options;
}

export function chooseLaunchBar(options: BarCutting[], minimumQuantity: number) {
  return options.filter(option => option.whole && option.quantity >= Math.max(1, minimumQuantity) && option.quantity <= 1_000_000)
    .sort((a, b) => Number(a.reusable) - Number(b.reusable) ||
      a.quantity - b.quantity || a.remainderMm - b.remainderMm || a.barCode.localeCompare(b.barCode))[0] ?? null;
}
