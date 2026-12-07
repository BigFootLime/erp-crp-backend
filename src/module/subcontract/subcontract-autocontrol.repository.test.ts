import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { bindSubcontractIssueAutocontrol } from "./subcontract-autocontrol.repository";
import { readSubcontractPredecessorsTx } from "../commande-fournisseur/repository/subcontract-purchase.repository";
import { hasFrozenMachiningAutocontrolPlan, readMachiningAutocontrolLots, recordSubcontractIssueAutocontrol } from "../qualite/repository/quality-360.repository";

vi.mock("../commande-fournisseur/repository/subcontract-purchase.repository", () => ({
  readSubcontractPredecessorsTx: vi.fn(),
}));
vi.mock("../qualite/repository/quality-360.repository", () => ({
  hasFrozenMachiningAutocontrolPlan: vi.fn(),
  readMachiningAutocontrolLots: vi.fn(),
  recordSubcontractIssueAutocontrol: vi.fn(),
}));
vi.mock("./subcontract-paper-proof.repository", () => ({ PAPER_SUBCONTRACT_ISSUE_COMMAND: "SUBCONTRACT_ISSUE_PAPER_PROOF" }));

const input = {ofId: 7, operationId: "op", issueId: "issue", lotId: "lot", quantity: 8, unit: "U", materialOriginId: null};
const actor = {user_id: 9} as Parameters<typeof bindSubcontractIssueAutocontrol>[2];
const subcontract = {id:"op",kind:"SOUS_TRAITANCE"};
function fixture(route: {id:string;kind:string|null}[]) {
  const query = vi.fn().mockResolvedValueOnce({rows: route}).mockResolvedValue({rows: []});
  const predecessor = vi.mocked(readSubcontractPredecessorsTx);
  predecessor.mockReset().mockResolvedValue([]);
  if (route.length > 1) predecessor.mockResolvedValueOnce([{id:"prev",label:"Phase",good:8,status:"DONE",processed:8}]);
  return {query, tx:{query} as unknown as PoolClient};
}

describe("périmètre d’autocontrôle au départ", () => {
  it("trace la décision sur un premier traitement sans simuler une fiche", async () => {
    const {tx,query} = fixture([subcontract]);
    expect(await bindSubcontractIssueAutocontrol(tx,input,actor)).toEqual([]);
    expect(query).toHaveBeenCalledTimes(2);
    const values = query.mock.calls[1][1];
    expect(values.slice(0,4)).toEqual(["issue",9,7,"SUBCONTRACT_ISSUE_AUTOCONTROL_SCOPE"]);
    expect(JSON.parse(values[5])).toEqual({lotId:"lot",operationId:"op",quantity:8,unit:"U",
      proofScope:"NOT_APPLICABLE",machiningOperationIds:[]});
  });

  it("ne conclut pas à une dispense si le type de phase est inconnu", async () => {
    const {tx,query} = fixture([subcontract,{id:"prev",kind:null}]);
    await bindSubcontractIssueAutocontrol(tx,input,actor);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("accepte le départ sans fiche papier pour un usinage sans plan figé", async () => {
    vi.mocked(hasFrozenMachiningAutocontrolPlan).mockResolvedValue(false);
    vi.mocked(readMachiningAutocontrolLots).mockResolvedValue([{ id: input.lotId }] as Awaited<ReturnType<typeof readMachiningAutocontrolLots>>);
    const {tx,query} = fixture([subcontract,{id:"prev",kind:"FRAISAGE"}]);
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: input.lotId }] });
    await expect(bindSubcontractIssueAutocontrol(tx,input,actor)).resolves.toEqual([]);
    expect(JSON.parse(query.mock.calls[1][1][5])).toMatchObject({ proofScope: "NOT_APPLICABLE", machiningOperationIds: [] });
    expect(recordSubcontractIssueAutocontrol).toHaveBeenCalledWith(tx, expect.objectContaining({ originLotId: input.lotId }), actor);
  });

  it("exige toujours le contrôle numérique pour un plan figé", async () => {
    vi.mocked(hasFrozenMachiningAutocontrolPlan).mockResolvedValue(true);
    vi.mocked(readMachiningAutocontrolLots).mockResolvedValue([{ id: input.lotId }] as Awaited<ReturnType<typeof readMachiningAutocontrolLots>>);
    vi.mocked(recordSubcontractIssueAutocontrol).mockRejectedValueOnce({ code: "SUBCONTRACT_AUTOCONTROL_REQUIRED" });
    const {tx,query} = fixture([subcontract,{id:"prev",kind:"FRAISAGE"}]);
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: input.lotId }] });
    await expect(bindSubcontractIssueAutocontrol(tx,input,actor)).rejects.toMatchObject({ code: "SUBCONTRACT_AUTOCONTROL_REQUIRED" });
    expect(JSON.parse(query.mock.calls[1][1][5])).toMatchObject({ proofScope: "REQUIRED", machiningOperationIds: ["prev"] });
  });
});
