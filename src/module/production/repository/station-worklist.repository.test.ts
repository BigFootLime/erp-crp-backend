import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../../../config/database", () => ({
  default: { query: mocks.query },
}));

import { repoResolveScan, repoWorklist } from "./station.repository";
import { dossierSourceHash } from "../domain/of-dossier";
import { svcScan, svcWorklist } from "../services/station.service";
import type { StationContext } from "../middlewares/station-authorization.middleware";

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
    expect(values).toEqual([null, null, null, false, false, null, true]);
    expect(sql).toContain("$1::uuid");
    expect(sql).toContain("$2::text");
    expect(sql).toContain("$3::text");
    expect(sql).toContain("$4::boolean");
    expect(sql).toContain("LIMIT CASE WHEN $5::boolean THEN 500 END");
    expect(sql).toContain('$5::boolean');
  });
  it.each([["0016", "16"], ["OF-16", null], ["9999999999999999999999", null]])(
    "adds the exact internal OF id for numeric searches without losing the free text %s", async (q, id) => {
      await repoWorklist({machineId:null,workshopZone:null,q,machineOnly:false,includeBlocked:true,materialOnly:true,limit:30});
      const [sql, values] = mocks.query.mock.calls.at(-1)!;
      expect(values).toEqual([null, q, null, false, true, id, true]);
      expect(sql).toContain("o.id = $6::bigint");
    },
  );
  it('applies the prepared material operation filter before the candidate limit',async()=>{
    await repoWorklist({machineId:null,workshopZone:null,q:null,machineOnly:false,includeBlocked:true,materialOnly:true,limit:30});
    const [sql,values]=mocks.query.mock.calls.at(-1)! as [string,unknown[]];
    expect(values[4]).toBe(true);
    expect(sql.indexOf("mn.technical_version_id=o.piece_technique_version_id")).toBeLessThan(sql.indexOf('LIMIT CASE WHEN $5::boolean THEN 500 END'));
  });
  it('resolves an OF scan only against prepared material operations in cutting mode', async () => {
    await repoResolveScan('OF-2026-0007', true);
    const [sql, values] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual(['OF-2026-0007', null, null, true]);
    expect(sql.match(/mn\.technical_version_id=o\.piece_technique_version_id/g)).toHaveLength(1);
    expect(sql.match(/NOT \$4::boolean/g)).toHaveLength(1);
    expect(sql).not.toContain("ORDER BY op.phase LIMIT 1");
  });
  it.each([
    ["OF-2026-0007/30", "OF-2026-0007", 30, null],
    ["https://atelier.invalid/ofs/OF-2026-0007/30", "OF-2026-0007", 30, null],
    ["16/30", "16", 30, "16"],
    ["https://atelier.invalid/ofs/16", "16", null, "16"],
    ["/ordres-fabrication/16", "16", null, "16"],
    ["/ofs/OF-ATELIER-A/30?source=scan", "OF-ATELIER-A", 30, null],
    ["https://atelier.invalid/ofs/16/30", "16", 30, "16"],
  ])("preserves the OF and optional phase from %s", async (code, numero, phase, id) => {
    await repoResolveScan(code, true);
    expect(mocks.query.mock.calls[0][1]).toEqual([numero, phase, id, true]);
  });
  it("does not resolve an invalid phase as a different OF", async () => {
    expect(await repoResolveScan("16/99999999999999999999", true)).toBeNull();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("keeps an exact numeric search ahead of incidental text matches", async () => {
    const rows = [116, 16].map(of_id => ({
      of_id, of_numero: of_id === 16 ? "OF-ATELIER-A" : "OF-116", of_statut: "EN_COURS",
      operation_id: "op-" + of_id, phase: 10, operation_status: "TODO",
      machine_is_available: true, has_technical_snapshot: true, has_plan_document: true,
      operation_remaining: 1, quantite_lancee: 1, active_by_user_id: null,
    }));
    mocks.query.mockResolvedValueOnce({rows: []}).mockResolvedValueOnce({rows});
    const station = { user: { id: 17 }, machine_id: null, device_zone: null } as StationContext;
    const result = await svcWorklist({station, query: {q: "16", limit: 1, material_only: true, machine_only: false, include_blocked: true}});
    expect(result).toMatchObject({total: 1, has_more: true, items: [{operation_id: "op-16"}]});
    mocks.query.mockResolvedValueOnce({rows: []}).mockResolvedValueOnce({rows});
    const next = await svcWorklist({station, query: {q:"16", offset:1, limit:1, material_only:true, machine_only:false, include_blocked:true}});
    expect(next).toMatchObject({has_more:false, items:[{operation_id:"op-116"}]});
  });
  it("affiche la phase sans préparation comme bloquée et ne la recommande jamais", async () => {
    const station = {user:{id:17},machine_id:null,device_zone:null} as StationContext;
    const query = {limit:5,material_only:true,machine_only:false,include_blocked:true};
    const row = {of_id:41,of_numero:"OF-41",of_statut:"EN_COURS",operation_id:"cut",phase:10,
      operation_status:"TODO",machine_is_available:true,has_technical_snapshot:true,has_plan_document:true,
      operation_remaining:10,quantite_lancee:10,active_by_user_id:17,material_preparation_required:true,
      prepared_operations:[],prepared_source_hash:dossierSourceHash({technicalHash:"hash",revision:"v",quantity:10,operations:[]}),
      technical_snapshot_sha256:"hash",piece_technique_version_id:"v"};
    mocks.query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[row]});
    expect(await svcWorklist({station,query})).toMatchObject({recommended_operation_id:null,items:[{
      material_preparation_required:true,readiness:"BLOCKED",work_state:"BLOCKED",mine:false,
      readiness_headline:expect.stringContaining("Confirmer la matière"),
      readiness_reasons:expect.arrayContaining([expect.objectContaining({code:"MATERIAL_PREPARATION_REQUIRED",severity:"BLOCKING"})]),
    }]});
    mocks.query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[row]});
    expect(await svcWorklist({station,query:{...query,include_blocked:false}})).toMatchObject({items:[]});
  });
  it("oriente vers la préparation de l’OF si le scan ne trouve aucune découpe ouverte", async () => {
    mocks.query.mockResolvedValueOnce({rows:[{id:41,numero:"OF-41",operation_id:null,phase:null}]});
    await expect(svcScan({station:{} as StationContext,body:{code:"41",material_only:true}}))
      .rejects.toMatchObject({code:"STATION_SCAN_NO_OPEN_OPERATION",message:expect.stringContaining("Matière et achats")});
  });
  it("filters blocked operations and prioritises mine before applying the requested page size", async () => {
    const rows = Array.from({length: 33}, (_, index) => ({
      of_id: index + 1, of_numero: "OF-" + (index + 1), of_statut: "EN_COURS",
      operation_id: "op-" + (index + 1), phase: 10, operation_status: "TODO",
      machine_is_available: index >= 30, has_technical_snapshot: true, has_plan_document: true,
      operation_remaining: 1, quantite_lancee: 1, active_by_user_id: index === 32 ? 17 : null,
    }));
    const station = { user: { id: 17 }, machine_id: null, device_zone: null } as StationContext;
    for (const include_blocked of [false, true]) {
      mocks.query.mockResolvedValueOnce({rows: []}).mockResolvedValueOnce({rows});
      const result = await svcWorklist({station, query: {limit: 2, material_only: true, machine_only: false, include_blocked}});
      expect(result).toMatchObject({total: 2, recommended_operation_id: "op-33",
        items: [{operation_id: "op-33"}, {operation_id: "op-31"}]});
    }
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
