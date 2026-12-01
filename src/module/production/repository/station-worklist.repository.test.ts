import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../../../config/database", () => ({
  default: { query: mocks.query },
}));

import { repoResolveScan, repoWorklist } from "./station.repository";
import { dossierSourceHash } from "../domain/of-dossier";

describe("repoWorklist", () => {
  beforeEach(() => {
    mocks.query.mockReset().mockResolvedValue({ rows: [] });
  });

  it("binds every PostgreSQL parameter with a deterministic type", async () => {
    await repoWorklist({
      machineId: null,
      workshopZone: null,
      q: null,
      machineOnly: false,
      includeBlocked: true,
      limit: 50,
    });

    const [sql, values] = mocks.query.mock.calls.at(-1)! as [string, unknown[]];
    expect(values).toEqual([null, null, null, false, false]);
    expect(sql).toContain("$1::uuid");
    expect(sql).toContain("$2::text");
    expect(sql).toContain("$3::text");
    expect(sql).toContain("$4::boolean");
    expect(sql).toContain("LIMIT 500");
    expect(sql).toContain('$5::boolean');
  });
  it('applies the prepared material operation filter before the candidate limit',async()=>{
    await repoWorklist({machineId:null,workshopZone:null,q:null,machineOnly:false,includeBlocked:true,materialOnly:true,limit:30});
    const [sql,values]=mocks.query.mock.calls.at(-1)! as [string,unknown[]];
    expect(values[4]).toBe(true);
    expect(sql.indexOf("mn.technical_version_id=o.piece_technique_version_id")).toBeLessThan(sql.indexOf('LIMIT 500'));
  });
  it('resolves an OF scan only against prepared material operations in cutting mode', async () => {
    await repoResolveScan('OF-2026-0007', true);
    const [sql, values] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual(['OF-2026-0007', null, null, true]);
    expect(sql.match(/mn\.technical_version_id=o\.piece_technique_version_id/g)).toHaveLength(2);
    expect(sql.match(/NOT \$4::boolean/g)).toHaveLength(2);
  });
  it("verifies a prepared OF against its current full route and quantity before limiting results", async () => {
    const operations = [
      { id: "cut", phase: 10, label: "Découpe", setup: 0.1, unit: 0.02, base: 1, coefficient: 1 },
      { id: "turn", phase: 20, label: "Tournage", setup: 0.5, unit: 0.03, base: 1, coefficient: 1 },
    ];
    const sourceHash = dossierSourceHash({technicalHash:"technical",revision:"A",quantity:10,operations});
    const draft = {
      of_statut: "BROUILLON",
      quantite_lancee: "10",
      technical_snapshot_sha256: "technical",
      piece_technique_version_id: "A",
      prepared_source_hash: sourceHash,
      prepared_operations: operations,
    };
    mocks.query.mockResolvedValue({ rows: [
      { ...draft, of_id: 4, quantite_lancee: "11" },
      { ...draft, of_id: 5, prepared_operations: operations.slice(0, 1) },
      { ...draft, of_id: 6, prepared_source_hash: null },
      { ...draft, of_id: 7, of_statut: "PLANIFIE" },
      { ...draft, of_id: 8 },
      { of_id: 9, of_statut: "EN_COURS" },
    ] });
    const rows = await repoWorklist({machineId:null,workshopZone:null,q:null,machineOnly:false,
      includeBlocked:false, limit:3});
    expect(rows.map(({of_id, prepared_prelaunch}) => [of_id, prepared_prelaunch])).toEqual([
      [7,true],[8,true],[9,false],
    ]);
    expect(mocks.query.mock.calls[0][0]).toContain("to_regclass('public.data_cutover_wip_operation_checkpoints')");
    expect(mocks.query).toHaveBeenCalledTimes(2);
    const [sql] = mocks.query.mock.calls.at(-1)! as [string, unknown[]];
    expect(sql).toContain("ORDER BY v.decided_at DESC,v.id DESC");
    expect(sql).toContain("validation.invalidated_at IS NULL");
    expect(sql).toContain("slot.archived_at IS NULL");
    expect(sql).toContain("r.statut='ACTIVE'");
  });
  it.each([
    ['2026-10-16', '2026-10-16'],
    [new Date(2026, 9, 16), '2026-10-16'],
    [null, null],
    [new Date(NaN), null],
    ['Fri Oct 16', null],
  ])('keeps the exact calendar deadline %s in the worklist', async (date, expected) => {
    mocks.query.mockResolvedValue({ rows: [{ date_fin_prevue: date }] });
    const rows = await repoWorklist({ machineId:null, workshopZone:null, q:null,
      machineOnly:false, materialOnly:true, includeBlocked:true, limit:50 });
    expect(rows[0].date_fin_prevue).toBe(expected);
    expect(mocks.query.mock.calls.at(-1)![0]).toContain("to_char(o.date_fin_prevue, 'YYYY-MM-DD')");
  });
});
