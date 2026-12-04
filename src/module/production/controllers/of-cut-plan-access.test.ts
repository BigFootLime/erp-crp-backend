import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { moduleAccessGate } from '../../access-control/middlewares/module-access-gate';
import { runWithAccountModuleAccessScope } from '../../access-control/context/account-module-access.context';
import { errorHandler } from '../../../middlewares/errorHandler';
import type { ResolvedAccessProfile, ResolvedModuleAccess } from '../../access-control/types/access-control.types';
import productionRouter from '../routes/production.routes';

const mocks = vi.hoisted(() => ({ profile: vi.fn(), write: vi.fn(), preview: vi.fn() }));
vi.mock('../../access-control/services/access-control.service', async original => ({
  ...await original<typeof import('../../access-control/services/access-control.service')>(),
  resolveAccessProfile: mocks.profile, getAccessProfile: mocks.profile,
}));
vi.mock('../../auth/middlewares/auth.middleware', async original => ({
  ...await original<typeof import('../../auth/middlewares/auth.middleware')>(),
  authenticateToken: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../repository/production.repository', async original => ({
  ...await original<typeof import('../repository/production.repository')>(),
  repoUpdateOrdreFabrication: mocks.write,
}));
vi.mock('../repository/of-launch-quantity.repository', () => ({ readOfLaunchQuantity: mocks.preview }));

const api = express();
api.use(express.json(), (req, _res, next) => {
  req.user = { id: 8, username: 'test', email: 'test@example.invalid', role: req.get('x-test-role') ?? 'Atelier' };
  runWithAccountModuleAccessScope(next);
}, moduleAccessGate);
api.use('/api/v1/production', productionRouter);
api.use(errorHandler);

function moduleDecision(module_key: string, allowed: boolean, source: ResolvedModuleAccess['source']): ResolvedModuleAccess {
  return { module_key, label: module_key, allowed, source, nav_page_keys: [] };
}
function grant(stock: ResolvedModuleAccess, purchases: ResolvedModuleAccess) {
  const profile: ResolvedAccessProfile = { is_superadmin: false, modules: [
    moduleDecision('production', true, 'OVERRIDE'), stock, purchases,
  ] };
  mocks.profile.mockResolvedValue(profile);
}
const stock = (allowed: boolean, source: ResolvedModuleAccess['source'] = 'OVERRIDE') => moduleDecision('stock', allowed, source);
const purchases = (allowed: boolean, source: ResolvedModuleAccess['source'] = 'OVERRIDE') => moduleDecision('commandes-fournisseurs', allowed, source);
const prefix = '/api/v1/production/ofs/5/';
const quantity = { expected_updated_at: '2026-11-30T12:00:00Z', quantite_lancee: 12 };
function cutPlan(reserve: boolean, buy: boolean) {
  return { requestId: '00000000-0000-4000-8000-000000000001', version: 'a'.repeat(64), lines: [{
    needKey: '00000000-0000-4000-8000-000000000002', purchaseBars: buy ? 1 : 0,
    bars: reserve ? [{ barId: '00000000-0000-4000-8000-000000000003', blanks: 2 }] : [],
  }] };
}
describe('coupe et droits inter-modules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.preview.mockResolvedValue({ ofId: 5 });
    mocks.write.mockResolvedValue({ id: 5 });
    grant(stock(false), purchases(false));
  });
  it.each(['launch-quantity', 'material/cut-plan'])('aligne les droits de la lecture %s', async path => {
    const read = () => request(api).get(prefix + path).set('x-test-role', 'Atelier');
    expect((await read().expect(200)).body).toMatchObject({ canReserve: false, canPurchase: false });
    grant(stock(true), purchases(false));
    expect((await read().expect(200)).body).toMatchObject({ canReserve: true, canPurchase: false });
    grant(stock(false), purchases(true));
    expect((await read().expect(200)).body).toMatchObject({ canReserve: false, canPurchase: true });
  });
  it.each(['launch-quantity', 'material/cut-plan'])('restitue les affectations existantes sans écriture sur %s', async path => {
    const bar = { id: 'bar-1', code: 'MP-8004-1', reservedForNeedMm: 2000, freeMm: 1020,
      reservationsForNeed: [{ reservationId: 'reservation-1', remainingMm: 2000 }] };
    const data = { ofId: 5, stock: { needs: [{ lots: [{ bars: [bar] }] }] } };
    mocks.preview.mockResolvedValueOnce(data);
    const result = await request(api).get(prefix + path).expect(200);
    expect(result.body).toMatchObject(data);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it.each(['launch-quantity', 'material/cut-plan'])('vérifie chaque action avant toute écriture sur %s', async path => {
    const body = path === 'launch-quantity' ? quantity : { expected_updated_at: quantity.expected_updated_at };
    const save = (reserve: boolean, buy: boolean, role = 'Administrateur') =>
      request(api).patch(prefix + path).set('x-test-role', role).send({ ...body, cutPlan: cutPlan(reserve, buy) });
    expect((await save(true, false).expect(403)).body.code).toBe('MATERIAL_RESERVE_FORBIDDEN');
    expect((await save(false, true).expect(403)).body.code).toBe('MATERIAL_PURCHASE_FORBIDDEN');
    grant(stock(true), purchases(false));
    await save(true, true).expect(403);
    expect(mocks.write).not.toHaveBeenCalled();
    await save(true, false, 'Atelier').expect(200);
    grant(stock(false), purchases(true));
    await save(false, true, 'Atelier').expect(200);
    grant(stock(true, 'DEFAULT'), purchases(true, 'DEFAULT'));
    await save(true, false, 'Atelier').expect(403);
    await save(false, true, 'Atelier').expect(403);
    await save(true, false, 'Magasin').expect(200);
    await save(false, true, 'Achats').expect(200);
    expect(mocks.write).toHaveBeenCalledTimes(4);
  });
  it('accepte la quantité seule avec le seul accès Production', async () => {
    await request(api).patch(prefix + 'launch-quantity').send(quantity).expect(200);
    expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({ patch: quantity, cutPlan: undefined }));
    expect(mocks.profile).toHaveBeenCalledTimes(1);
  });
});
