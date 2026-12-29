import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished } from "vitest"
import pool from "../../config/database"
import { createCuttingFixture, transaction } from "./cutting-yield.fixture"
import { confirmOfScheduleTx } from "../../module/planning/repository/planning-confirmation.repository"
import { confirmOfMaterial } from "../../module/production/repository/of-material-confirmation.repository"
import { materialDebitSchema } from "../../module/production/validators/of-material.validators"
import { debitOfMaterial } from "../../module/production/repository/of-material-debit.repository"
import { consumableCommand } from "../../module/production/repository/consumable-command.repository"
import { getOperationReadiness } from "../../module/production/repository/operation-readiness.repository"
import { readMaterialTx } from "../../module/production/repository/of-material.repository"
import { repoStartExecution,repoFinishOperation,repoPreviewFinishOperation } from "../../module/production/repository/production-execution.repository"
import { finishOperationPreviewSchema } from "../../module/production/validators/production-execution.validators"

export async function subcontractRouteFixture(produce = true, materialProvider: "CRP"|"SUPPLIER" = "CRP", frozenOrder = materialProvider === "SUPPLIER") {
  const {audit,actor,prepare} = await createCuttingFixture(pool,{assignedResources:true,directReceipt:true,externalAfterCut:true})
  const {f,request} = await prepare(10,1,10,false,false,100)
  if(!f.external)throw new Error("Phase externe manquante")
  const operation=f.external
  const supplied = materialProvider === "SUPPLIER"
  const order=randomUUID(),line=randomUUID(),evidence=randomUUID()
  await transaction(pool,async tx=>{
    await tx.query(`INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut)
      VALUES($1,$2,$3,'ENVOYEE')`,[order,"CF-"+f.code,f.supplier])
    await tx.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,statut_ligne,designation,quantite,unite,of_id,article_id,delai_jours)
      VALUES($1,$2,'SOUS_TRAITANCE','ACTIVE','Traitement de recette',10,'U',$3,$4,3)`,[line,order,f.ofId,f.output])
    const version=(await tx.query("SELECT piece_technique_version_id FROM public.ordres_fabrication WHERE id=$1",[f.ofId])).rows[0]
    const plan={documentId:evidence,versionId:randomUUID(),pieceVersionId:version.piece_technique_version_id,
      filename:"plan-recette.pdf",sha256:createHash("sha256").update("Plan de recette").digest("hex")}
    await tx.query(`INSERT INTO public.subcontract_purchase_origins(line_id,of_id,operation_id,created_by,preparation_snapshot)
      VALUES($1,$2,$3,$4,$5)`,[line,f.ofId,operation,actor,JSON.stringify({materialProvider,leadBasis:"WORKING",...(frozenOrder?{plan}:{})})])
    if (frozenOrder) {
      const expected = ["BON_LIVRAISON","CERTIFICAT_CONFORMITE",...(supplied?["CERTIFICAT_MATIERE"]:[])]
      await tx.query("UPDATE public.commande_fournisseur_ligne SET documents_attendus=$2 WHERE id=$1",[line,expected])
      const frozen=JSON.stringify({official_snapshot:{subcontract_services:[{lineId:line,position:1,materialProvider,plan}]}})
      await tx.query(`UPDATE public.commande_fournisseur SET version_document=1,date_envoi=now() WHERE id=$1`,[order])
      await tx.query(`INSERT INTO public.commande_fournisseur_document(commande_id,version,titre,payload,sha256,generated_by,sent_at)
        VALUES($1,1,'Bon fictif de recette',$2,$3,$4,now())`,[order,frozen,createHash("sha256").update(frozen).digest("hex"),actor])
    }
    await tx.query(`INSERT INTO public.ged_document_classes(class_key,domain,label,nature,allowed_mime_types,allowed_extensions,max_size_bytes)
      VALUES('TEST626','TEST','Pièce de recette','EVIDENCE',ARRAY['application/pdf'],ARRAY['pdf'],1000000)
      ON CONFLICT DO NOTHING`)
    await tx.query(`INSERT INTO public.ged_documents(id,code,class_key,title)
      VALUES($1,$2,'TEST626','Justificatif de recette')`,[evidence,"GED-"+f.code])
  },true)
  if(produce) {
    await confirmOfMaterial(f.ofId,request,audit,true)
    await transaction(pool, tx=>confirmOfScheduleTx(tx,f.ofId,actor),true)
    const cut = {of_id:f.ofId,operation_id:f.operation}
    const readiness=await getOperationReadiness(f.ofId)
    if(!readiness.enabled)throw new Error("Avancement indisponible")
    const phase=readiness.operations.find(o=>o.id===f.operation)!
    expect(phase.canStart).toBe(true)
    expect(phase.warnings).toEqual([])
    await repoStartExecution({body:{...cut,activity_code:"PRODUCTION",expected_readiness_version:readiness.version,
      acknowledged_warning_codes:phase.warnings.map(w=>w.code)},operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"})
    const ready=await readMaterialTx(pool,f.ofId)
    const active=ready.needs[0].reservations[0],bar=Object.values(ready.needs[0].barInventories!)[0].bars[0]
    const pointage=(await pool.query("SELECT id FROM public.production_pointages WHERE operation_id=$1 AND operator_user_id=$2 AND status='RUNNING'",[f.operation,actor])).rows[0]
    await debitOfMaterial(f.ofId,materialDebitSchema.parse({
      expectedVersion:ready.version,idempotencyKey:randomUUID(),operationId:f.operation,pointageId:pointage.id,
      good:10,scrap:0,scrapReason:null,note:"Débit pour dix pièces à traiter",
      sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity:1000,yield:{good:10,scrap:0},
        bars:[{barId:bar.id,expectedVersion:bar.version,quantity:1000,yield:{good:10,scrap:0}}]}],successorOperationId:operation,
    }),audit)
    const body=finishOperationPreviewSchema.parse({body:{...cut,qty_good:0,complete_operation:true}}).body
    const preview=await repoPreviewFinishOperation({body,operatorUserId:actor})
    const done=await repoFinishOperation({body:{...body,preview_hash:preview.preview_hash},operatorUserId:actor,
      idempotencyKey:randomUUID(),actorRole:audit.user_role,audit})
    expect(done.operation_status).toBe("DONE")
  }
  async function received(quantity:number, conversion:{unit:string,stockUnit:string|null,coefficient:number|null}={unit:"U",stockUnit:"U",coefficient:1}) {
    const lot=randomUUID(), receipt=randomUUID(), receiptLine=randomUUID()
    const receiptKey=randomUUID()
    await consumableCommand({},"TEST626_RECEIPT",{idempotencyKey:receiptKey},audit,async tx=>{
      await tx.query(`INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by)
        VALUES($1,$2,$3,'QUARANTAINE',$4,$4)`,[lot,f.output,"LOT-RETOUR-"+lot,actor])
      await tx.query(`INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by)
        VALUES($1,$2,$3,'OPEN',$4,$4)`,[receipt,"RF-ST-"+receipt.slice(0,12),f.supplier,actor])
      await tx.query(`INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,commande_fournisseur_ligne_id,
        designation,qty_received,unite,lot_id,created_by,updated_by,processing_policy,stock_unit,stock_conversion_coef)
        VALUES($1,$2,1,$3,$4,'Retour de traitement',$5,$8,$6,$7,$7,'PIECES_CONTROLE_EMBALLAGE',$9,$10)`,[receiptLine,receipt,f.output,line,quantity,lot,actor,
          conversion.unit,conversion.stockUnit,conversion.coefficient])
      if(frozenOrder) {
        await tx.query(`UPDATE public.receptions_fournisseurs SET confirmation_state='CONFIRMED',confirmation_key=$2,
          confirmed_by=$3,confirmed_at=now() WHERE id=$1`,[receipt,receiptKey,actor])
        await tx.query("UPDATE public.commande_fournisseur SET statut=$2 WHERE id=$1",[order,quantity===10?"RECUE":"PARTIELLEMENT_RECUE"])
      }
      return {id:receipt}
    })
    async function documents() {
      const directory=await mkdtemp(join(tmpdir(),"cerp-external-"))
      const files:string[]=[]
      onTestFinished(async()=>{for(const path of files) await unlink(path);await rmdir(directory)})
      for(const kind of ["BON_LIVRAISON","CERTIFICAT_CONFORMITE",...(supplied?["CERTIFICAT_MATIERE"]:[])]) {
        const name=kind+"-"+lot+".txt", path=join(directory,name)
        const bytes=Buffer.from("Justificatif fictif "+name)
        await writeFile(path,bytes,{flag:"wx"})
        files.push(path)
        await pool.query(`INSERT INTO public.reception_fournisseur_documents
          (reception_id,reception_line_id,document_type,label,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
          VALUES($1,$2,$3,$4,$5,$5,$6,'text/plain',$7,$8,$9)`,[receipt,receiptLine,
          kind==="CERTIFICAT_CONFORMITE"?"AUTRE":kind,kind,name,path,bytes.length,createHash("sha256").update(bytes).digest("hex"),actor])
      }
    }
    return {lot,receipt,receiptLine,documents}
  }
  return {order,line,of:f.ofId,operation,issueLot:f.lot,evidence,actor,audit,received,supplier:f.supplier,successor:f.turning}
}
