import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
const ports = vi.hoisted(() => ({ eligible: vi.fn(), coverage: vi.fn(), intents: vi.fn(), prepare: vi.fn() }));
vi.mock('./planning-of-eligibility.repository', () => ({ readPlanningEligibleOfIds: ports.eligible }));
vi.mock('../../client/services/client-contract-coverage.service', () => ({ readClientContractCoverageTx: ports.coverage }));
vi.mock('../../client/repository/client-contract-replenishment-intents.repository', () => ({ readReplenishmentProducerIntents: ports.intents }));
vi.mock('../../client/domain/client-contract-replenishment-intent-preparation', () => ({ prepareContractReplenishmentWithIntents: ports.prepare }));
import { confirmAdvanceNeed, listOfAdvances, OF_ADVANCE_SQL } from './of-advance.repository';

const row = { root_id: 'first', event_id: 'ev', client_id: 'secret-id', contract_id: 'secret-contract',
  of_id: '56', number: 'OF-56', target: '2027-03-26', original: '2027-03-31', total: 2, quantity: '25.000',
  reference: 'F11', start_month: '2027-03', months: 3, committed: null };
const query = vi.fn();
const tx = { query } as unknown as PoolClient;
beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue({ rows: [row] });
  ports.eligible.mockResolvedValue(['56']);
  ports.coverage.mockResolvedValue({ clock: { today: '2027-02-01' }, report: { demands: [{ id: 'm', target_date: row.target }] },
    contract: { lines: [] }, allSources: [] });
  ports.prepare.mockReturnValue({ current_contract_intent_allocations: [
    { intent_id: 'first', demand_id: 'm', target_review_required: true },
  ] });
});

describe('OF proposés au planning', () => {
  it('garde la dernière preuve du bon contrat et exclut une gamme engagée à temps, sans prévision', async () => {
    const list = await listOfAdvances(tx,{ page: 2, search: 'F11' });
    expect(query).toHaveBeenCalledWith(OF_ADVANCE_SQL,[null,'F11',25]);
    expect(OF_ADVANCE_SQL).toContain('ev.plan_id=p.id AND ev.contract_id=p.contract_id');
    expect(OF_ADVANCE_SQL).toContain('r.contract_id=g.contract_id AND r.root_of_id::text=g.of_id');
    expect(OF_ADVANCE_SQL).toContain('bool_and(link.finish IS NOT NULL)');
    expect(OF_ADVANCE_SQL).toContain('OR committed IS NULL OR committed>deadline');
    expect(OF_ADVANCE_SQL).not.toMatch(/forecast|INSERT|UPDATE|DELETE/i);
    expect(list.items[0]).toMatchObject({ ofId: 56, quantity: 25, status: 'OPEN', targetDay: row.target });
    expect(JSON.stringify(list)).not.toMatch(/secret|contract|client|event|root_id/);
    expect(ports.coverage).not.toHaveBeenCalled();
  });
  it('distingue un brouillon non prêt, engagé à temps, commencé et échéance passée', async () => {
    ports.eligible.mockResolvedValue([]);
    query.mockResolvedValue({ rows: [row, {...row, on_time: true}, {...row, started: true}] });
    expect((await listOfAdvances(tx,{page:1})).items.map(item => item.status)).toEqual(['PREPARE','ON_TIME','PROTECTED']);
    ports.eligible.mockResolvedValue(['56']);
    query.mockResolvedValue({ rows: [{...row, passed:true}] });
    expect((await listOfAdvances(tx,{page:1})).items[0].status).toBe('EXPIRED');
  });
  it('recalcule le besoin avant le calcul et refuse l’intention réaffectée à 57', async () => {
    const candidate = (await listOfAdvances(tx, {page:1,ofId:56})).items[0];
    expect(await confirmAdvanceNeed(tx,candidate)).toMatchObject({count:2,targetDay:row.target});
    ports.prepare.mockReturnValue({current_contract_intent_allocations:[
      {intent_id:'second',demand_id:'m',target_review_required:true},
    ]});
    await expect(confirmAdvanceNeed(tx,candidate)).rejects.toMatchObject({ status:409,code:'OF_ADVANCE_OBSOLETE' });
    expect(ports.coverage).toHaveBeenCalledTimes(2);
  });
  it('refuse un dossier modifié, un jeton étranger et un OF déjà planifié sans lancer la simulation', async () => {
    const candidate = (await listOfAdvances(tx,{page:1})).items[0];
    query.mockResolvedValueOnce({rows:[{...row, event_id:'new'}]}).mockResolvedValueOnce({rows:[{...row,on_time:true}]});
    await expect(confirmAdvanceNeed(tx,candidate)).rejects.toMatchObject({status:409});
    await expect(confirmAdvanceNeed(tx,candidate)).rejects.toMatchObject({status:409});
    await expect(confirmAdvanceNeed(tx,{...candidate,ofId:57})).rejects.toMatchObject({status:409});
    expect(ports.coverage).not.toHaveBeenCalled();
  });
});
