import { describe, expect, it, vi } from "vitest";
import type { CumpJournalSource } from "../domain/cump-posting-source";
import { customerReturnOwnsMovement, preventManualReturnRelease, requireReturnDisposition, originalCustomerIssue } from "./customer-return-guard";

describe("Stock des retours client", () => {
  it("interdit compensation de la sortie d’origine et de l’entrée de retour, ainsi que libération manuelle", async () => {
    const query=vi.fn().mockResolvedValue({rows:[{}]});
    const tx={query} as never;
    expect(await customerReturnOwnsMovement(tx,"sm")).toBe(true);
    expect(query.mock.calls[0][0]).toContain("OR original_movement_id=");
    await expect(preventManualReturnRelease(tx,"lot")).rejects.toMatchObject({status:409,code:"CUSTOMER_RETURN_CONTROL_REQUIRED"});
    await expect(requireReturnDisposition(tx,["lot"])).rejects.toMatchObject({code:"CUSTOMER_RETURN_CONTROL_REQUIRED"});
    expect(query.mock.calls[2][0]).toMatch(/RECHECK[\s\S]+validation_date IS NULL[\s\S]+FULL','PARTIAL','REJECT/);
  });
  it("laisse les lots sans retour lié et les dispositions décidées suivre les règles existantes", async () => {
    const query=vi.fn().mockResolvedValue({rows:[]});
    const tx={query} as never;
    expect(await customerReturnOwnsMovement(tx,"sm")).toBe(false);
    await preventManualReturnRelease(tx,"lot");
    await requireReturnDisposition(tx,["lot"]);
    await requireReturnDisposition(tx,[]);
    expect(query).toHaveBeenCalledTimes(3);
  });
  it("valorise le retour par sa sortie physique et ignore les achats ordinaires", async () => {
    const proof = {id:"retour",original_movement_id:"sortie"};
    const query=vi.fn().mockResolvedValue({rows:[proof]});
    const tx={query} as never;
    const source={movement_type:"IN",source_document_type:"BON_LIVRAISON",source_document_id:"bl",quantity:"1.000"};
    const read=(snapshot:unknown)=>originalCustomerIssue(tx,{movement_id:"entree",source_snapshot:snapshot} as CumpJournalSource);
    expect(await read({...source,source_document_type:"RECEPTION_FOURNISSEUR"})).toBeNull();
    expect(await read({...source,movement_type:"OUT"})).toBeNull();
    expect(query).not.toHaveBeenCalled();
    expect(await read(source)).toEqual(proof);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("delivery_customer_returns"),["entree","bl","1.000"]);
  });
});
