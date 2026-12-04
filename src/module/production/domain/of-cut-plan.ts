import { z } from 'zod';
import type { MaterialBarCoverage } from './of-material-bars';
import { quantity, type MaterialLot } from './of-material';

export const cutPlanSchema = z
  .object({
    version: z.string().regex(/^[a-f0-9]{64}$/),
    requestId: z.string().guid(),
    lines: z
      .array(
        z
          .object({
            needKey: z.string().guid(),
            purchaseBars: z.number().int().min(0).max(100000),
            receiptLotId: z.string().guid().optional(),
            replaceReservationId: z.string().guid().optional(),
            bars: z
              .array(
                z
                  .object({ barId: z.string().guid(), blanks: z.number().int().positive().max(1000000) })
                  .strict(),
              )
              .max(1000),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type CutPlan = z.infer<typeof cutPlanSchema>;

export function describeCutLots(
  need: {
    candidates: ReadonlyArray<{ lot: MaterialLot; reasons: string[]; available: number }>;
    barInventories?: Record<string, MaterialBarCoverage>;
    reservations?: ReadonlyArray<{ id: string; status: string; unexpired: boolean }>;
  },
  acceptsLot: (lotId: string) => boolean,
) {
  const reservationsForNeed = new Set(need.reservations
    ?.filter(reservation => reservation.status === 'ACTIVE' && reservation.unexpired)
    .map(reservation => reservation.id));
  return [...need.candidates]
    .sort((a, b) => a.lot.receivedAt.localeCompare(b.lot.receivedAt) || a.lot.id.localeCompare(b.lot.id))
    .map(({ lot, reasons, available }) => {
      const inventory = need.barInventories?.[lot.batchId];
      const held = new Map<string, number>();
      const heldForNeed = new Map<string, { reservationId: string; remainingMm: number }[]>();
      for (const hold of inventory?.holds ?? []) {
        held.set(hold.barId, (held.get(hold.barId) ?? 0) + hold.remainingMm);
        if (reservationsForNeed.has(hold.reservationId)) {
          const allocations = heldForNeed.get(hold.barId) ?? [];
          allocations.push({ reservationId: hold.reservationId, remainingMm: quantity(hold.remainingMm) });
          heldForNeed.set(hold.barId, allocations);
        }
      }
      const blockers = [...reasons];
      if (!acceptsLot(lot.id)) blockers.push('Limite d’origines matière ou traçabilité à vérifier.');
      if (inventory?.status !== 'CONFIRMED' && !blockers.includes(inventory?.warning ?? ''))
        blockers.push(inventory?.warning ?? 'Inventaire des barres à confirmer.');
      return {
        id: lot.id,
        batchId: lot.batchId,
        code: lot.code,
        receivedAt: lot.receivedAt,
        available,
        blockers,
        barInventoryStatus: inventory?.status ?? 'UNCONFIRMED',
        bars: (inventory?.bars ?? []).map((bar) => ({
          id: bar.id,
          code: bar.code ?? lot.code,
          version: bar.version,
          lengthMm: bar.lengthMm,
          reservationsForNeed: heldForNeed.get(bar.id) ?? [],
          reservedForNeedMm: quantity((heldForNeed.get(bar.id) ?? []).reduce((sum, hold) => sum + hold.remainingMm, 0)),
          freeMm: Math.max(0, quantity(bar.lengthMm - (bar.depreciatedMm ?? 0) - (held.get(bar.id) ?? 0))),
        })),
      };
    });
}
