import { describe, expect, it } from 'vitest';
import { describeCutLots } from './of-cut-plan';
import type { MaterialLot } from './of-material';
import { chooseLaunchBar, estimateLaunchBars } from './of-launch-bar';

const proposeLaunchBar = (...args: [Parameters<typeof estimateLaunchBars>[0], number, (id: string) => boolean]) =>
  chooseLaunchBar(estimateLaunchBars(args[0], args[2]), args[1]);

const need = {
  key: 'need', designation: 'Inox', articleId: 'article', unit: 'mm', required: 1500, reserved: 0,
  consumed: 0, expected: 0, receivedBlocked: 0,
  requirements: { grade: null, condition: null, ownerClientId: null, dimensions: {}, certificates: [], manualChecks: [] },
  debitRule: { form: 'BAR' as const, stockUnit: 'mm', unitsPerBlank: 295, kerfPerBlank: 5, yieldValidated: true, piecesPerBlank: 2 },
  candidates: [{ lot: { id: 'lot', code: 'L-1', batchId: 'b' }, available: 3200, reasons: [] }],
};
const inventory = (lengthMm: number) => ({
  b: { status: 'CONFIRMED' as const, version: '1', warning: null,
    bars: [{ id: 'bar', code: 'B-1', batchId: 'b', lengthMm, version: 1 }],
    holds: [],
  },
});

describe('proposition de quantité par barre disponible', () => {
  it('inclut le trait de scie et garde le reliquat de 150 mm', () => {
    const bar = proposeLaunchBar({ ...need, barInventories: inventory(3150) }, 12, () => true);
    expect(bar).toMatchObject({ quantity: 20, remainderMm: 150, reusable: true });
    expect(proposeLaunchBar({ ...need, barInventories: inventory(3149.999) }, 12, () => true))
      .toMatchObject({ quantity: 20, remainderMm: 149.999, reusable: false });
  });

  it('écarte les barres engagées pour un autre OF et respecte la quantité prévue', () => {
    const available = inventory(3150);
    expect(proposeLaunchBar({ ...need, barInventories: available }, 21, () => true)).toBeNull();
    expect(proposeLaunchBar({ ...need, barInventories: available }, 12, () => false)).toBeNull();
    const held = { b: { ...available.b, holds: [{ barId: 'bar', remainingMm: 300, reservationId: 'autre' }] } };
    expect(proposeLaunchBar({ ...need, barInventories: held }, 12, () => true)).toBeNull();
    const insufficient = { ...need, candidates: [{ ...need.candidates[0], available: 2700 }] };
    expect(proposeLaunchBar({ ...insufficient, barInventories: available }, 12, () => true)).toBeNull();
  });
});

it('affiche la longueur réservée pour ce besoin en séparant les autres attributions', () => {
  const available = inventory(3020);
  const lot = {
    ...need.candidates[0].lot, articleId: 'article', unit: 'mm', quality: 'LIBERE', available: 520,
    receivedAt: '2026-12-01', grade: null, condition: null, ownerClientId: null,
    dimensions: {}, certificates: [], manualVerified: false,
  } satisfies MaterialLot;
  const [cutLot] = describeCutLots({
    candidates: [{ lot, available: 520, reasons: [] }],
    reservations: [
      { id: 'ce-besoin', status: 'ACTIVE', unexpired: true },
      { id: 'deuxieme', status: 'ACTIVE', unexpired: true },
      { id: 'expiree', status: 'ACTIVE', unexpired: false },
      { id: 'annulee', status: 'RELEASED', unexpired: true },
    ],
    barInventories: { b: { ...available.b, holds: [
      { barId: 'bar', remainingMm: 1500, reservationId: 'ce-besoin' },
      { barId: 'bar', remainingMm: 500, reservationId: 'deuxieme' },
      { barId: 'bar', remainingMm: 300, reservationId: 'autre-besoin' },
      { barId: 'bar', remainingMm: 100, reservationId: 'expiree' },
      { barId: 'bar', remainingMm: 100, reservationId: 'annulee' },
    ] } },
  }, () => true);
  expect(cutLot).toMatchObject({ barInventoryStatus: 'CONFIRMED', bars: [{ id: 'bar', reservedForNeedMm: 2000, freeMm: 520 }] });
  expect(cutLot.bars[0]).toHaveProperty('reservationsForNeed', [
    {reservationId: 'ce-besoin', remainingMm: 1500},
    {reservationId: 'deuxieme', remainingMm: 500},
  ]);
});
