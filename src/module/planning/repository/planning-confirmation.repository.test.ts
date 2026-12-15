import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

const readOfDossierTx = vi.hoisted(() => vi.fn());
vi.mock("../../production/repository/of-dossier.repository", () => ({ readOfDossierTx }));

import { confirmOfScheduleTx } from "./planning-confirmation.repository";

const operation = { phase: 10, status: "TODO", planned: true, start: '2026-11-30T08:00:00Z', end: '2026-11-30T09:00:00Z' };

function transaction(status: string) {
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ status }] }).mockResolvedValue({ rows: [] });
  return { tx: { query } as unknown as PoolClient, query };
}

describe("confirmOfScheduleTx", () => {
  beforeEach(() => readOfDossierTx.mockReset());

  it("confirms a fully placed OF without writing actual production dates", async () => {
    const { tx, query } = transaction("BROUILLON");
    readOfDossierTx.mockResolvedValue({ status: "COMPLETE", operations: [operation, { phase: 20, status: "DONE", planned: false }] });

    await expect(confirmOfScheduleTx(tx, 42, 5)).resolves.toEqual({ kind: "CONFIRMED" });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[1][0]).toContain("of_component_requirements");
    expect(query.mock.calls[2][0]).toMatch(/SET statut='PLANIFIE',updated_at=clock_timestamp\(\),updated_by=/);
    expect(query.mock.calls[2][1]).toEqual([42, 5]);
  });

  it("refuse un montage avant son composant même si chaque créneau existe", async () => {
    const {tx,query} = transaction("BROUILLON");
    readOfDossierTx.mockResolvedValue({status:"COMPLETE",operations:[operation]});
    query.mockResolvedValueOnce({rows:[{phase:10, supplier:41}]});
    await expect(confirmOfScheduleTx(tx,42,5)).resolves.toEqual({
      kind:"BLOCKED", reason:"OPERATIONS_NOT_FULLY_PLANNED", missingPhases:[10],
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain("child.available_at>assembly.start_at");
  });

  it("reports the exact unfinished unplaced phase without changing the OF", async () => {
    const { tx, query } = transaction("BROUILLON");
    readOfDossierTx.mockResolvedValue({ status: "COMPLETE", operations: [operation, { phase: 20, status: "TODO", planned: false }, { phase: 30, status: "CANCELLED", planned: false }] });

    await expect(confirmOfScheduleTx(tx, 42, 5)).resolves.toEqual({
      kind: "BLOCKED", reason: "OPERATIONS_NOT_FULLY_PLANNED", missingPhases: [20],
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing state after a replay or once execution has begun", async () => {
    readOfDossierTx.mockResolvedValue({ status: "COMPLETE", operations: [operation] });
    for (const status of ["PLANIFIE", "EN_COURS"]) {
      const { tx, query } = transaction(status);
      await expect(confirmOfScheduleTx(tx, 42, 5)).resolves.toEqual({ kind: "ALREADY_CONFIRMED" });
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.calls[1][0]).toContain("of_component_requirements");
    }
  });

  it("never confirms a stale technical validation based on slots alone", async () => {
    const { tx, query } = transaction("BROUILLON");
    readOfDossierTx.mockResolvedValue({ status: "REVALIDATION_REQUIRED", operations: [operation] });

    await expect(confirmOfScheduleTx(tx, 42, 5)).resolves.toMatchObject({ kind: "BLOCKED", reason: "DOSSIER_INCOMPLETE" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("refuse une date de sous-traitance incomplète même si un début a été engagé", async () => {
    const { tx, query } = transaction("BROUILLON");
    readOfDossierTx.mockResolvedValue({ status: "COMPLETE", operations: [{ ...operation, end: null }] });
    await expect(confirmOfScheduleTx(tx, 42, 5)).resolves.toMatchObject({kind:'BLOCKED',missingPhases:[10]});
    expect(query).toHaveBeenCalledTimes(1);
  });
});
