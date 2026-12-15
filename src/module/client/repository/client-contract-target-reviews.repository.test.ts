import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { appendReplenishmentEvent, readReplenishmentPlan, readReplenishmentReplay } from './client-contract-replenishment.repository';
import type { PreparedContractReplenishmentResult } from '../types/client-contract-replenishment.types';

describe('replenishment target review readback', () => {
  it('retains the warning in the existing immutable event and reads only this contract and plan', async () => {
    const target_reviews = [{ article_code: 'F11', unit: 'U', quantity: '15', kind: 'FIRM' as const,
      demand_target_date: '2027-03-26', due_date: '2027-03-26', of_target_date: '2027-03-31', of_number: 'OF-56' }];
    const result: PreparedContractReplenishmentResult = {
      event_id: 'event', unchanged: true, plan: {
        id: 'plan', contract_id: 'contract', contract_version: 2, status: 'CURRENT', purpose: 'PREPARATION_ONLY',
        fingerprint: 'a'.repeat(64), coverage_snapshot_hash: 'b'.repeat(64), start_month: '2027-01', months: 6,
        as_of_date: '2026-12-15', created_at: '2026-12-15T12:00:00Z', created_by: 1, actor_label: 'Test',
        target_reviews, proposals: [],
      },
    };
    const query = vi.fn().mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [result.plan] }).mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ request_hash: 'hash', result_payload: result }] });
    const tx = { query } as unknown as Pick<PoolClient, 'query'>;
    await appendReplenishmentEvent(tx, { eventId: 'event', contractId: 'contract', actor: 1, key: 'key',
      hash: 'hash', previousId: 'plan', result });
    expect(JSON.parse(query.mock.calls[0][1][7]).plan.target_reviews).toEqual(target_reviews);
    expect((await readReplenishmentPlan(tx, 'contract'))?.target_reviews).toEqual(target_reviews);
    const sql = query.mock.calls[1][0];
    expect(sql).toContain('e.plan_id=p.id AND e.contract_id=p.contract_id');
    expect(sql).toContain('ORDER BY e.created_at DESC,e.id DESC LIMIT 1');
    expect(sql).toContain("'{plan,target_reviews}'");
    expect((await readReplenishmentReplay(tx, 1, 'key'))?.result_payload.plan.target_reviews).toEqual(target_reviews);
    expect(query.mock.calls.slice(1).every(([statement]) => !/INSERT|UPDATE|DELETE/.test(statement))).toBe(true);
  });
});
