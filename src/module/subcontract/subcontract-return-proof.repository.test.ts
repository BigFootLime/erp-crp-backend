import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { readSubcontractReturnSources, assertSubcontractReturnVerified } from "./subcontract-return-proof.repository";

vi.mock("./subcontract-paper-proof.repository", () => ({ PAPER_SUBCONTRACT_ISSUE_COMMAND: "SUBCONTRACT_ISSUE_PAPER_PROOF" }));

const source = { originId: "origin", issueId: "issue", lotCode: "LOT-A", ofId: 12, operationId: "op", quantity: 5, unit: "U" };
const database = (rows: unknown[]) => ({query: vi.fn().mockResolvedValue({rows})}) as unknown as PoolClient;

describe("preuves d’autocontrôle des lots de traitement", () => {
  it("conserve les quatre situations de preuve dans un même retour", async () => {
    const tx = database([
      {...source, proofs: [{operationId: "machining", mode: "DIGITAL", measurements: []}]},
      {...source, proofs: [], proofScope: "NOT_APPLICABLE", requiredOperations: []},
      {...source, proofs: [], proofScope: "REQUIRED"},
      {...source, proofs: [], proofScope: null},
    ]);
    expect((await readSubcontractReturnSources(tx,"line")).map(item => item.proofStatus))
      .toEqual(["VERIFIED", "NOT_APPLICABLE", "MISSING", "UNDETERMINED"]);
  });

  it.each([["REQUIRED", "SUBCONTRACT_RETURN_PROOF_REQUIRED"], [null, "SUBCONTRACT_RETURN_PROOF_UNDETERMINED"]])(
    "refuse la poursuite sans justificatif de départ (%s), même avec un ancien constat", async (proofScope,code) => {
      const tx = database([{...source, proofScope, proofs: [], recorded: {verdict:"CONFORME",appearance:"OK"}}]);
      await expect(assertSubcontractReturnVerified(tx,"line","origin")).rejects.toMatchObject({code,status:409});
    });

  it("exige le contrôle du retour même si l’autocontrôle d’usinage est non applicable", async () => {
    const tx = database([{...source, proofs: [], proofScope: "NOT_APPLICABLE", requiredOperations: []}]);
    await expect(assertSubcontractReturnVerified(tx,"line")).rejects.toMatchObject({code:"SUBCONTRACT_RETURN_CONTROL_REQUIRED"});
  });

  it("refuse un relevé numérique incomplet et une dispense sans périmètre tracé", async () => {
    const tx = database([
      {...source, proofs: [{operationId: "A"}], proofScope: "REQUIRED", requiredOperations: ["A","B"]},
      {...source, proofs: [], proofScope: "NOT_APPLICABLE"},
    ]);
    expect((await readSubcontractReturnSources(tx,"line")).map(item => item.proofStatus))
      .toEqual(["MISSING", "UNDETERMINED"]);
  });

  it("préserve les retours déjà contrôlés et les flux hors traitement", async () => {
    await expect(assertSubcontractReturnVerified(database([]),"line")).resolves.toBeUndefined();
    const tx = database([{...source, proofs: [], proofScope: "NOT_APPLICABLE", requiredOperations: [], recorded: {verdict:"CONFORME",appearance:"OK"}}]);
    await expect(assertSubcontractReturnVerified(tx,"line")).resolves.toBeUndefined();
  });
});
