import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmDraftCutPlanTx } from './of-cut-plan.repository';

const m = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), link: vi.fn() }));
vi.mock('./of-material.repository', () => ({
  readMaterialTx: m.read, saveMaterialConfigurationTx: m.save, linkUnassignedMaterialPurchasesTx: m.link,
}));
vi.mock('../../stock/repository/stock-reservation.repository', () => ({}));
vi.mock('../../commande-fournisseur/repository/material-purchasing.repository', () => ({}));
vi.mock('./material-bar-coverage.repository', () => ({}));
vi.mock('../../stock/repository/material-bar-inventory.repository', () => ({}));
vi.mock('./material-reservation-availability.repository', () => ({}));
vi.mock('./of-cut-plan-receipt.repository', () => ({}));
vi.mock('./of-material-receipts.repository', () => ({}));
vi.mock('./of-dossier.repository', () => ({}));
vi.mock('./of-component-coverage.repository', () => ({}));

const tx = { query: vi.fn().mockResolvedValue({ rows: [{}] }) };
const reservation = { status: 'ACTIVE', unexpired: true, cut_source_ref: 'line', cut_version_id: 'version',
  article_id: 'stock', lot_id: 'lot', stock_batch_id: 'batch' };
const need = { key: 'line', articleId: 'stock', operationId: 'cut', requirements: { manualChecks: [] },
  required: 430, debitRule: { form: 'BAR', stockUnit: 'mm', piecesPerBlank: 1, unitsPerBlank: 10, kerfPerBlank: 0 },
  reservations: [reservation] };
const confirm = async (overrides: object) => {
  m.read.mockResolvedValue({ technicalVersion: 'version', technicalHash: 'frozen', previousNeeds: [],
    cuttingOperationIds: ['cut'], needs: [{ ...need, ...overrides }] });
  await confirmDraftCutPlanTx(tx as never, 42, { user_id: 7 } as never);
};

describe('validation du plan de coupe réservé avant gel', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('enregistre la définition confirmée pour la même opération et le même indice', async () => {
    await confirm({});
    expect(m.save).toHaveBeenCalledWith(tx, 42, 'version', 'frozen', expect.objectContaining({ key: 'line' }),
      expect.objectContaining({ operationId: 'cut', debitRule: need.debitRule }), 430, 7);
    expect(m.link).toHaveBeenCalledOnce();
  });
  it.each([
    { operationId: null }, { id: 'existing' }, { requirements: { manualChecks: ['Vérifier'] } },
    { reservations: [{ ...reservation, cut_version_id: 'old' }] },
    { reservations: [{ ...reservation, cut_source_ref: 'other' }] },
    { reservations: [] }, { consumed: 12 },
  ])('conserve la confirmation manuelle ou existante pour %o', async overrides => {
    await confirm(overrides);
    expect(m.save).not.toHaveBeenCalled();
    expect(m.link).not.toHaveBeenCalled();
  });
});
