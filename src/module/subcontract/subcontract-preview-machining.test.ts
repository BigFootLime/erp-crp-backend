import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { previewMachiningControls } from "./subcontract-autocontrol.repository";
import type { IssueProposal } from "./subcontract-issue-proposal";

const cut = { id: "c", phase: 10, label: "Découpe" };
const mill = { id: "m", phase: 20, label: "Fraisage" };
const proposal: IssueProposal = {
  operation_id: "t", of_id: 57, of_number: "OF-57", unit: "U", phase: 40, label: "Anodisation",
  source_kind: "WIP", predecessors: [mill], validated_qty: 5, issued_qty: 0,
  remaining_qty: 5, available_qty: 5, suggested_qty: 5, origins: [], blocker: null,
};
const client = (rows: {id:string}[]) => ({query: vi.fn().mockResolvedValue({ rows })});

describe("Indiquer les relevés manquants dès la lecture du départ", () => {
  it("désigne la phase exacte d'une branche non contrôlée, sans proposer d'envoi", async () => {
    const db = client([{ id: cut.id }]);
    const result = await previewMachiningControls(db as unknown as PoolClient, proposal, [cut, mill]);
    expect(result).toMatchObject({
      available_qty: 0, suggested_qty: 0, origins: [], validated_qty: 5,
      blocker: { code: "SUBCONTRACT_AUTOCONTROL_REQUIRED", control_operation: mill },
    });
    expect(result.blocker?.message).toContain("phase 20");
    expect(db.query).toHaveBeenCalledOnce();
    expect(db.query.mock.calls[0][0]).not.toMatch(/FOR UPDATE|INSERT INTO|DELETE FROM/);
    expect(proposal.available_qty).toBe(5);
  });
  it("laisse le contrôle complet du lot et des quantités à la transaction de départ", async () => {
    const db = client([{id: mill.id}]);
    expect(await previewMachiningControls(db as unknown as PoolClient, proposal, [mill])).toBe(proposal);
  });
  it("préserve le motif initial et ne réclame aucun autocontrôle sans plan", async () => {
    const db = client([]);
    const exhausted = { ...proposal, available_qty: 0, blocker: { code: "SUBCONTRACT_OVER_ISSUE", message: "Fait" } };
    expect(await previewMachiningControls(db as unknown as PoolClient, exhausted, [mill])).toBe(exhausted);
    expect(await previewMachiningControls(db as unknown as PoolClient, proposal, [])).toBe(proposal);
    expect(db.query).not.toHaveBeenCalled();
  });
});
