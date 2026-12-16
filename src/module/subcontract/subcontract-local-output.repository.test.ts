import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { reviewSubcontractOutputSchema } from "../production/validators/production-execution.validators";
import { canReviewLocalOutput, requireLocalOutputReview, reopenReviewedOperation, reviewableLocalOutput } from "./subcontract-local-output.repository";

const ref = {
  package_id: "00000000-0000-4000-8000-000000000101",
  operation_id: "00000000-0000-4000-8000-000000000102",
  of_id: 7, phase: 30, row_version: 2, qty_good: 3,
};
const declaration = "00000000-0000-4000-8000-000000000103";
const body = { reason: "Déclaration en double avant départ", review: ref };
const txWith = (...returns: unknown[]) => {
  const query = vi.fn();
  for (const result of returns) query.mockResolvedValueOnce(result);
  return { tx: { query } as unknown as PoolClient, query };
};
const installed = { rows: [{ installed: true }] };

describe("Revue d'une ancienne déclaration locale de sous-traitance", () => {
  it("refuse les champs imprévus, les quantités non entières et les motifs vides", () => {
    expect(reviewSubcontractOutputSchema.safeParse({body}).success).toBe(true);
    for (const bad of [{...body, reason: "  "}, {...body, bypass: true}, {...body, review: {...ref, qty_good: 1.5}},
      {...body, review: {...ref, qty_good: 0}}, {...body, review: {...ref, user_id: 4}}]) {
      expect(reviewSubcontractOutputSchema.safeParse({body: bad}).success).toBe(false);
    }
    expect(canReviewLocalOutput(null)).toBe(false);
    expect(canReviewLocalOutput("Lecture")).toBe(false);
  });
  it("masque la revue avant migration et sur une réponse ambiguë", async () => {
    const absent = txWith({rows: [{ installed: false }]});
    expect(await reviewableLocalOutput(absent.tx, ref.package_id)).toBeNull();
    expect(absent.query).toHaveBeenCalledTimes(1);
    const duplicate = txWith(installed, {rows: [ref,ref]});
    expect(await reviewableLocalOutput(duplicate.tx, ref.package_id)).toBeNull();
  });
  it.each([{phase: 40},{of_id: 8},{row_version: 3},{qty_good: 4},{operation_id: declaration},{declaration_id: ref.operation_id}])(
    "refuse toute confirmation périmée %o", async change => {
      const {tx,query} = txWith(installed, {rows: [{...ref, declaration_id: declaration, ...change}]});
      await expect(requireLocalOutputReview(tx, declaration, ref)).rejects.toMatchObject({code: "SUBCONTRACT_REVIEW_CHANGED"});
      expect(query).toHaveBeenCalledTimes(2);
    });
  it("verrouille les dossiers métier sans exiger la modification du journal de quantités", async () => {
    const {tx,query} = txWith(installed, {rows: [{...ref, declaration_id: declaration}]});
    await expect(requireLocalOutputReview(tx, declaration, ref)).resolves.toEqual({...ref,review:"SUBCONTRACT_VOID_LOCAL_V1"});
    expect(query.mock.calls[1][0]).toMatch(/FOR UPDATE OF w,l,cf,op,o,p\s*$/);
  });
  it("exige un solde nul vérifié avant de rouvrir", async () => {
    const {tx,query} = txWith({rowCount:0});
    await expect(reopenReviewedOperation(tx,ref)).rejects.toMatchObject({code: "SUBCONTRACT_REVIEW_INCOMPLETE"});
    expect(query.mock.calls[0][0]).toContain("subcontract_local_output_reviewed(op.id)");
  });
});
