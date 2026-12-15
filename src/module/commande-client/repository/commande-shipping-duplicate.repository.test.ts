import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe,expect,it,vi } from "vitest";
import ts from "typescript";
import { HttpError } from "../../../utils/httpError";

// Run the actual transaction against a recording client. Keep all invoice and
// delivery bindings out of the copy, even when the original has already shipped.
const file=ts.createSourceFile("repository.ts", fs.readFileSync(path.join(__dirname,"commande-client.repository.ts"),"utf8"),
  ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
const declaration=file.statements.find((s):s is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(s) && s.name?.text==="repoDuplicateCommande")!;
const script=ts.transpileModule(declaration.getText(file).replace(/^export /,"")+"\nrepoDuplicateCommande(id);",
  {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;

function exercise(shipping:string|null,rate:string|null,lines=true){
  const original={numero:"CMD-87",client_id:"002",order_type:"FERME",currency:"USD",remise_globale:"10",
    shipping_fee_ht:shipping,shipping_fee_tax_rate_percent:rate,total_ht:"999",total_ttc:"999",ar_sent_at:"2026-01-02"};
  const query=vi.fn(async(sql:string,_args?:unknown[])=>{
    if(sql.includes("FROM public.commande_client"))return {rows:[{order_type:"FERME",fulfilment_mode:"STANDARD"}]};
    if(sql.includes("FROM commande_client"))return {rows:[original]};
    if(sql.includes("SELECT nextval"))return {rows:[{id:"91"}]};
    return {rows:[]};
  });
  const client={query,release:vi.fn()};
  const events=vi.fn(),receipt=vi.fn(),write=vi.fn();
  const result:Promise<{id:number}>=runInNewContext(script,{
    id:"87",pool:{connect:async()=>client},toInt:Number,HttpError,isSupplierDropship:()=>false,assertNoContractCall:vi.fn(),
    assertNewOrderClientTx:vi.fn(),generateCommandeCode:async()=>"CMD-91",
    readCommandeDuplicateLinesTx:async()=>lines?[{designation:"Pièce",quantite:5,prix_unitaire_ht:10,remise_ligne:null,taux_tva:20}]:[],
    insertCommandeLignes:write,insertCommandeEvent:events,repoEnsureCommandeWorkflowCheckpoints:vi.fn(),queueCommandeCreationPdf:receipt,
  });
  return {result,query,client,write,events,receipt};
}

describe("Duplication et port de vente",()=>{
  it.each([["8.50","5.5000"],["12.35","0.0000"],[null,null]])("copie le forfait %s avec la TVA %s, sans aucun rattachement",async (fee,rate)=>{
    const {result,query,client,write,events,receipt}=exercise(fee,rate);
    await expect(result).resolves.toMatchObject({id:91});
    const [read]=query.mock.calls.find(([sql])=>sql.includes("FROM commande_client"))!;
    expect(read).toContain("shipping_fee_ht::text");
    expect(read).toContain("shipping_fee_tax_rate_percent::text");
    const [sql,args]=query.mock.calls.find(([sql])=>sql.includes("INSERT INTO commande_client"))!;
    expect(sql).toMatch(/total_ttc,\s*currency,\s*shipping_fee_ht,\s*shipping_fee_tax_rate_percent/);
    expect(sql).toContain("$24,$25,$26,$27");
    expect(args).toHaveLength(27);
    expect(args?.slice(-6)).toEqual(["10",0,0,"USD",fee,rate]);
    expect(query.mock.calls.map(([text])=>text).join(" ")).not.toMatch(/facture_shipping_charges|facture_ligne|urgency|ar_sent_at|stock_reservations/);
    expect(write).toHaveBeenCalledWith(client,"91",[expect.objectContaining({quantite:5,prix_unitaire_ht:10})],expect.anything());
    if(fee)expect(events).toHaveBeenCalledWith(client,expect.objectContaining({
      commande_id:91,new_values:{source_commande_id:87,currency:"USD",shipping_fee_ht:fee,shipping_fee_tax_rate_percent:rate}}));
    else expect(events).not.toHaveBeenCalled();
    expect(receipt).toHaveBeenCalledWith(client,expect.objectContaining({commandeId:"91"}));
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(receipt.mock.invocationCallOrder[0]);
    expect(query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
  });
  it("refuse une copie du port seul sans ligne commerciale",async()=>{
    const {result,query,write}=exercise("8.50","20.0000",false);
    await expect(result).rejects.toMatchObject({status:409,code:"SHIPPING_DUPLICATE_LINES_REQUIRED"});
    expect(write).not.toHaveBeenCalled();
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  });
});
