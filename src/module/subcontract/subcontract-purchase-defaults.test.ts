import { describe, expect, it, vi } from "vitest";
import { subcontractInstructionsTx, subcontractPlanReference } from "./subcontract-purchase-defaults";
import { subcontractDefinitionSchema } from "../stock/validators/subcontract-definition";

describe("subcontract purchase defaults", () => {
  const identity = {pieceCode:" P123 ", indice:" B ", versionPlan:" PLAN-B "};
  it("preserves a supplied or historical reference, then uses the selected version, then the piece and index", () => {
    expect(subcontractPlanReference(identity,"MANUEL","OLD")).toBe("MANUEL");
    expect(subcontractPlanReference(identity,undefined,"OLD")).toBe("OLD");
    expect(subcontractPlanReference(identity)).toBe("PLAN-B");
    expect(subcontractPlanReference({...identity,versionPlan:" "})).toBe("PLAN-ST-P123-B");
    expect(() => subcontractPlanReference({...identity,versionPlan:"X".repeat(201)})).toThrow(/200/);
    expect(subcontractDefinitionSchema.safeParse({piece_technique_id:"10000000-0000-4000-8000-000000000001",
      piece_technique_version_id:"10000000-0000-4000-8000-000000000002",family_label:"Usinage",description:"Fraiser",
      material_provider:"CRP"}).success).toBe(true);
  });
  it("retains a manual note and appends each article instruction once, including multiline comments", async () => {
    const tx = {query:vi.fn().mockResolvedValue({rows:[{code:"ST-A",comment:"Sous film\nà plat"},{code:"ST-B",comment:" Contrôler "}]})};
    const original = "Livrer mardi\nST-A : Sous film\nà plat";
    expect(await subcontractInstructionsTx(tx,["a","a","b"],original)).toBe(original+"\nST-B : Contrôler");
    await expect(subcontractInstructionsTx(tx,["a"],"X".repeat(3999))).rejects.toMatchObject({code:"SUBCONTRACT_INSTRUCTIONS_TOO_LONG"});
    tx.query.mockClear();
    expect(await subcontractInstructionsTx(tx,[],"Note")).toBe("Note");
    expect(tx.query).not.toHaveBeenCalled();
  });
});
