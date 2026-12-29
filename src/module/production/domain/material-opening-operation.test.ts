import { describe, expect, it } from 'vitest';
import { openingOperation } from './material-opening-operation';
import type { WipMaterialOpeningProjection } from '../wip-material-opening/wip-material-opening.types';

const purchase = { id: 'purchase', article_id: 'article', phase: 10 };
const rule = { form: 'UNIT' as const, stockUnit: 'kg', unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: false };
const completed = { phase: 10, operationId: 'actual', sourceId: 'original', articleId: 'article', unit: 'KG', ownerClientId: null };
const opening: WipMaterialOpeningProjection = { sourceRef: 'purchase', consumed: 5, needId: null,
  origin: 'CUTOVER_OPENING', checkpointId: 'bound-checkpoint', completed: [completed] };
const read = (facts: WipMaterialOpeningProjection[]) => openingOperation(facts, purchase, [{id:'actual'}], rule, 5, null);

describe('attestation de consommation avant reprise', () => {
  it('identifie une seule phase active, terminée avant la reprise', () => {
    expect(read([opening])).toBe('actual');
    expect(openingOperation([opening], { ...purchase, gamme_operation_id: 'different' }, [{id:'actual'}], rule, 5, null)).toBeNull();
    expect(read([opening, opening])).toBeNull();
    expect(read([{ ...opening, completed: [completed, completed] }])).toBeNull();
  });
  it.each([{ consumed: 4 }, { sourceRef: 'other' }, { completed: [] }, { completed: undefined }])(
    'ne propose aucune reprise si la preuve est partielle ou absente', mismatch => {
      expect(read([{ ...opening, ...mismatch }])).toBeNull();
    });
  it.each([{ operationId:'obsolete' }, { phase: 20 }, { unit: 'g' }, { articleId: 'other' }, { ownerClientId: 'other' }])(
    'ne transporte pas une preuve sur une autre définition', mismatch => {
      expect(read([{ ...opening, completed: [{ ...completed, ...mismatch }] }])).toBeNull();
    });
});
