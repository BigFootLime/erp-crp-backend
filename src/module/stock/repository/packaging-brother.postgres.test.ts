import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { packagingIntentCommand, packagingReceiptCommand } from "../validators/finished-packaging.validators";
import { readFinishedPackaging, recordBrotherReceipt, recordPackagingPrint } from "./finished-packaging.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  process.env.CERP_BROTHER_POSTGRES_TEST === "1" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";

it("limite le résultat au compteur et la cible au modèle, jamais au nom du poste", () => {
  const cmd = { idempotencyKey:randomUUID(),reason:"Demande d’étiquettes" };
  expect(packagingIntentCommand.parse(cmd)).toEqual(cmd);
  for (const model of ["Alias Windows", "QL-9100","",null])
    expect(packagingIntentCommand.safeParse({...cmd,brother:{firstPackage:1,model}}).success).toBe(false);
  for (const value of [-1,0.5,1001,"2",null])
    expect(packagingReceiptCommand.safeParse({idempotencyKey:cmd.idempotencyKey,acknowledged:value}).success).toBe(false);
});

describe.skipIf(!isolated)("Journal de conditionnement sur la base de recette jetable", () => {
  let lot: string, actor: number;
  const packaging = randomUUID();
  const target = { model:"QL-810W" as const,firstPackage:1 };
  const last = async () => (await readFinishedPackaging(lot)).records.find(r=>r.id===packaging)?.lastBrother;

  beforeAll(async () => {
    const row = (await pool.query(`SELECT l.id::text AS lot,u.id AS actor,o.id AS work
      FROM public.lots l CROSS JOIN public.users u CROSS JOIN public.ordres_fabrication o LIMIT 1`)).rows[0];
    lot = row.lot;
    actor = row.actor;
    await pool.query(`INSERT INTO public.finished_lot_packaging
      (id,lot_id,of_id,policy_snapshot,portion_quantities,quantity,technical_hash,reason,created_by,idempotency_key,request_hash)
      VALUES ($1,$2,$3,'{}','[4,4,2]',10,'fixture','Conditionnement fictif de recette',$4,$5,'fixture')`,
      [packaging,lot,row.work,actor,randomUUID()]);
  });
  afterAll(async () => { await pool.end(); });

  it("ignore les téléchargements et interdit un acquittement pour un PDF", async () => {
    const key = randomUUID();
    await recordPackagingPrint(lot,packaging,key,"Téléchargement de recette",actor);
    expect(await last()).toBeNull();
    await expect(recordBrotherReceipt(lot,packaging,key,3,actor)).rejects.toMatchObject({code:"PACKAGING_PRINT_NOT_FOUND"});
    await expect(recordPackagingPrint(lot,packaging,key,"Téléchargement de recette",actor,target))
      .rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"});
  });

  it("sérialise demandes et retours, protège la portée et garde la réponse inconnue jusqu’à confirmation", async () => {
    const key = randomUUID();
    const send = () => recordPackagingPrint(lot,packaging,key,"Impression de recette",actor,target);
    const requested = await Promise.all([send(),send()]);
    expect(requested.filter(x=>x.replayed)).toHaveLength(1);
    expect(await last()).toMatchObject({ ...target, labelCount:3, acknowledged:null, recordedAt:null });
    for(const args of [[lot,packaging,actor+1],[randomUUID(),packaging,actor],[lot,randomUUID(),actor]] as const) {
      await expect(recordBrotherReceipt(args[0],args[1],key,2,args[2])).rejects.toMatchObject({code:"PACKAGING_PRINT_NOT_FOUND"});
    }
    await expect(recordBrotherReceipt(lot,packaging,key,4,actor)).rejects.toMatchObject({code:"PACKAGING_RANGE"});
    const report = () => recordBrotherReceipt(lot,packaging,key,2,actor);
    const results = await Promise.all([report(),report()]);
    expect(results.filter(x=>x.replayed)).toHaveLength(1);
    await expect(recordBrotherReceipt(lot,packaging,key,1,actor)).rejects.toMatchObject({code:"PACKAGING_RECEIPT_CONFLICT"});
    expect(await last()).toMatchObject({ ...target,labelCount:3,acknowledged:2,recordedAt:expect.any(String) });
  });

  it("compte uniquement la reprise et conserve la dernière cible après un téléchargement",async()=>{
    const key = randomUUID();
    await recordPackagingPrint(lot,packaging,key,"Reprise du colis 3",actor,{...target,firstPackage:3});
    await expect(recordBrotherReceipt(lot,packaging,key,2,actor)).rejects.toMatchObject({code:"PACKAGING_RANGE"});
    await recordBrotherReceipt(lot,packaging,key,1,actor);
    await recordPackagingPrint(lot,packaging,randomUUID(),"Copie PDF de recette",actor);
    expect(await last()).toMatchObject({ model:target.model, firstPackage:3,labelCount:1,acknowledged:1 });
    await expect(recordPackagingPrint(lot,packaging,randomUUID(),"Colis inexistant",actor,{...target,firstPackage:4}))
      .rejects.toMatchObject({code:"PACKAGING_RANGE"});
  });
});
