import { randomUUID } from "node:crypto"
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterAll, describe, expect, it, onTestFinished } from "vitest"
import pool from "../config/database"
import { repoAttachDocuments, repoRemoveDocument } from "../module/receptions/repository/receptions.repository"
import { prepareGroupedReceipt } from "../module/receptions/repository/grouped-receipts.repository"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_RECEIPT_FILES_PG === "1"

describe.runIf(isolated)("Dépôt des justificatifs sur un brouillon isolé",()=>{
  afterAll(async()=>{ await pool.end() })
  it("deux dépôts concurrents, réponse perdue et refus d’un fichier différent ou retiré",async()=>{
    const check = (await pool.query(`SELECT current_database() db, current_user AS owner,
       to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
       (SELECT id FROM public.users WHERE username='KEENAN') AS id`)).rows
    expect(check).toEqual([{db:"cerp_test",owner:"cerp_e2e",disposable:true,id:expect.any(Number)}])
    const audit={user_id:check[0].id,ip:null,user_agent:"CERP E2E fictif",device_type:null,os:null,browser:null,path:"/test/depot",page_key:null,client_session_id:null}
    const supplierId=randomUUID()
    const reference="BL-"+supplierId.slice(0,8)
    await pool.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,'Transport fictif')",[supplierId,reference])
    const receipt=await prepareGroupedReceipt({idempotencyKey:randomUUID(),supplierId,reference,date:"2026-12-30"},audit)
    const dir=await mkdtemp(join(tmpdir(),"cerp-quai-"))
    const paths:string[]=[]
    onTestFinished(async()=>{
      await Promise.all(paths.map(file=>rm(file,{force:true})))
      await rmdir(join(dir,".secure-delete")).catch(e=>{if(e.code!=="ENOENT") throw e})
      await rmdir(dir)
    })
    const key=randomUUID()
    const send=async (text="BL fictif A",label="BL",actor=audit.user_id,uploadKey=key)=>{
      const path=join(dir,randomUUID()+".txt")
      paths.push(path)
      const content=Buffer.from(text)
      await writeFile(path,content,{flag:"wx"})
      const file={path,originalname:"BL.txt",mimetype:"text/plain",size:content.length} as Express.Multer.File
      return repoAttachDocuments(receipt.id,{document_type:"BON_LIVRAISON",label,uploadKey},[file],{...audit,user_id:actor})
    }
    const [first,again]=await Promise.all([send(),send()])
    expect(first).toHaveLength(1)
    expect(again).toEqual(first)
    expect(await send()).toEqual(first)
    for (const changed of [()=>send("BL fictif B"),()=>send(undefined,"Certificat"),()=>send(undefined,undefined,-1)]) {
      await expect(changed()).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"})
    }
    const docs=await pool.query("SELECT id FROM public.reception_fournisseur_documents WHERE reception_id=$1",[receipt.id])
    expect(docs.rows).toEqual([{id:first![0]!.id}])
    await repoRemoveDocument(receipt.id,first![0]!.id,audit)
    await expect(send()).rejects.toMatchObject({code:"RECEIPT_DOCUMENT_REMOVED"})
    const fresh=await send(undefined,undefined,undefined,randomUUID())
    expect(fresh?.[0]?.id).not.toBe(first?.[0]?.id)
  })
})
