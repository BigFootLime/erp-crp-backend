import { separateUnidentifiedReturn } from '../domain/return-excess';
import { requireTraceability } from '../../stock/validators/traceability'
import { randomUUID } from "node:crypto";
import { assertDeliveryNoteTx } from "./receipt-delivery-note.repository";
import { assertDraftReceiptCertificate } from './receipt-subcontract-documents';
import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import { consumableCommand } from '../../production/repository/consumable-command.repository';
import { lockFutureMaterialSupplyTx } from '../../production/repository/material-future-supply.repository';
import { lockMaterialReceiptRecipientsTx } from '../../production/repository/of-material-receipts.repository';
import { closeFullyStockedMaterialReceipt,repoCreateReception,repoCreateLine,repoCreateLotForLine,repoCreateStockReceiptLocked,type AuditContext } from './receptions.repository';
import { expectedTreatmentReturnSql, readExpectedReceiptLinesTx } from './expected-receipts.repository';
import { readOffStockSurplusTx } from './off-stock-surplus.repository';
import {assertToolReceiptNotPostedTx} from '../../outils/repository/tool-receipt-guard';
import {postToolReceiptTx} from './receipt-tool-stock.repository';
import type { PrepareGroupedReceipt,ConfirmGroupedReceipt } from '../validators/grouped-receipts.validators';
import { RECEIPT_EVIDENCE_POLICY } from '../validators/grouped-receipts.validators';
import { roleHasCommandeFournisseurCapability } from '../../commande-fournisseur/domain/commande-fournisseur-rbac';
import { groupedMaterialBarPortions, RECEIPT_MATERIAL_BARS_CONFIRMED } from '../domain/grouped-material-bars';
import { processingEvent } from './receipt-processing.repository';
import type { MaterialBarLabelGroup, OnReceiptApplied } from '../domain/receipt-bar-labels';
import { bindReceiptSubcontractTx, readReceiptSubcontract } from "./receipt-subcontract.repository";
import { assertTreatmentReceiptDraft, TREATMENT_RECEIPT_PREPARE, treatmentReceiptDraftSql } from "./treatment-receipt-access";

export async function prepareGroupedReceipt(body:PrepareGroupedReceipt,audit:AuditContext,treatmentsOnly=false){
  return consumableCommand({},treatmentsOnly ? TREATMENT_RECEIPT_PREPARE : 'RECEIPT_PREPARE',body,audit,async tx=>{
    const supplier=(await tx.query('SELECT id FROM public.fournisseurs WHERE id=$1::uuid',[body.supplierId])).rows[0];
    if(!supplier)throw new HttpError(422,'RECEIPT_SUPPLIER_REQUIRED','Fournisseur introuvable.');
    if (treatmentsOnly && !(await tx.query(`SELECT 1 FROM public.commande_fournisseur_ligne l
      JOIN public.commande_fournisseur c ON c.id=l.commande_id WHERE c.fournisseur_id=$1::uuid AND l.statut_ligne='ACTIVE'
        AND c.statut IN('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE','RECUE') AND ${expectedTreatmentReturnSql} LIMIT 1`, [body.supplierId])).rowCount)
      throw new HttpError(403,'TREATMENT_RECEIPT_NOT_EXPECTED','Aucun retour expédié de ce fournisseur n’est attendu.');
    // A second tab has another idempotency key. Serialize the physical BL
    // before allocating a number. Only offer this operator's own resumable draft.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended(
      concat_ws(':','supplier-receipt-draft',$1::uuid,$2::date,lower(btrim($3::text))),0))`,
      [body.supplierId,body.date,body.reference]);
    const existing=(await tx.query<{id:string;number:string}>(`
      SELECT r.id,r.reception_no AS number FROM public.receptions_fournisseurs r
      WHERE r.fournisseur_id=$1::uuid AND r.reception_date=$2::date
        AND lower(btrim(r.supplier_reference))=lower(btrim($3::text))
        AND r.created_by=$4 AND r.status='OPEN' AND r.confirmation_state='DRAFT'
        AND NOT EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.reception_id=r.id)
        AND ${treatmentsOnly ? treatmentReceiptDraftSql('r','$4') : `EXISTS(
          SELECT 1 FROM public.consumable_commands command WHERE command.actor_id=$4
          AND command.command_type IN('RECEIPT_PREPARE','${TREATMENT_RECEIPT_PREPARE}')
          AND command.response->>'id'=r.id::text)`}
      ORDER BY r.created_at DESC,r.id LIMIT 1 FOR UPDATE OF r`,
      [body.supplierId,body.date,body.reference,audit.user_id])).rows[0];
    if(existing)throw new HttpError(409,'RECEIPT_DRAFT_EXISTS',
      'Vous avez déjà un pointage ouvert pour ce BL à cette date. Reprenez-le ou vérifiez la référence.',existing);
    const receipt=await repoCreateReception({fournisseur_id:body.supplierId,supplier_reference:body.reference,reception_date:body.date},audit,tx);
    await tx.query("UPDATE public.receptions_fournisseurs SET confirmation_state='DRAFT' WHERE id=$1::uuid",[receipt.id]);
    return {id:receipt.id,number:receipt.reception_no,state:'DRAFT' as const};
  });
}

export async function confirmGroupedReceipt(receiptId:string,body:ConfirmGroupedReceipt,audit:AuditContext,treatmentsOnly=false,applied?:OnReceiptApplied,mayExceed=false){
  const actionBody={...body,receiptId};
  return consumableCommand({},treatmentsOnly ? 'RECEIPT_CONFIRM_TREATMENT' : 'RECEIPT_CONFIRM',actionBody,audit,async tx=>{
    const lineIds=body.lines.map(l=>l.lineId);
    // Line creation and stock posting share this lock. Take it before any OF,
    // order or receipt locks, including when the final posting closes the order.
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    await tx.query(`SELECT id FROM public.ordres_fabrication WHERE id IN(SELECT besoin_of_id FROM public.commande_fournisseur_ligne_besoin WHERE ligne_id=ANY($1::uuid[]) AND NOT annule) ORDER BY id FOR UPDATE`,[lineIds]);
    await lockFutureMaterialSupplyTx(tx,lineIds);
    const receipt=(await tx.query<{id:string;number:string;supplierId:string;bill:string|null;state:string|null;status:string}>(`SELECT id::text,reception_no AS number,fournisseur_id::text AS "supplierId",supplier_reference AS bill,confirmation_state AS state,status FROM public.receptions_fournisseurs WHERE id=$1::uuid FOR UPDATE`,[receiptId])).rows[0];
    if(!receipt)throw new HttpError(404,'RECEIPT_NOT_FOUND','Réception introuvable.');
    if(treatmentsOnly) await assertTreatmentReceiptDraft(tx,receiptId,audit.user_id);
    if(receipt.state!=='DRAFT'||receipt.status!=='OPEN')throw new HttpError(409,'RECEIPT_ALREADY_CONFIRMED','Cette réception est déjà validée ou annulée. Relisez son résultat avant de saisir une nouvelle livraison.');
    if((await tx.query('SELECT 1 FROM public.reception_fournisseur_lignes WHERE reception_id=$1::uuid LIMIT 1',[receiptId])).rows.length)
      throw new HttpError(409,'RECEIPT_DRAFT_HAS_LINES','Ce brouillon contient déjà des lignes officielles. Faites vérifier la réception.');
    const documentIds=await assertDeliveryNoteTx(tx,receiptId);
    const current=await readExpectedReceiptLinesTx(tx,{page:1,pageSize:100},lineIds,treatmentsOnly);
    const actor=(await tx.query<{role:string}>('SELECT role FROM public.users WHERE id=$1',[audit.user_id])).rows[0];
    const canExceed = mayExceed && roleHasCommandeFournisseurCapability(actor?.role,'over_receipt');
    for(const submitted of body.lines){
      const line=current.items.find(i=>i.id===submitted.lineId);
      if(!line||line.supplierId!==receipt.supplierId)throw new HttpError(422,'RECEIPT_SUPPLIER_MISMATCH','Les lignes sélectionnées doivent appartenir au fournisseur de ce BL.');
      // Les autres outils sont vérifiés dans la transaction d’entrée immédiate.
      if (line.toolId && line.qualityRequired) await assertToolReceiptNotPostedTx(tx,"purchase-order",line.toolId,receipt.supplierId,receipt.bill);
      if (line.dispatchRequired) throw new HttpError(409, 'SUBCONTRACT_DISPATCH_REQUIRED',
        'Depuis l’OF, rattachez la ligne à la phase de sous-traitance et enregistrez le départ réel des pièces avant de valider la réception.');
      if (line.requiredCertificate && body.evidencePolicy !== RECEIPT_EVIDENCE_POLICY) {
        throw new HttpError(409, 'RECEIPT_CLIENT_UPDATE_REQUIRED',
          `Actualisez l’ERP ou rouvrez CERP après sa mise à jour. Le BL et le brouillon ${receipt.number} sont conservés. Reprenez ce pointage dans « À réceptionner » pour joindre le certificat.`,
          { receiptId, receiptNumber: receipt.number });
      }
      const choice = separateUnidentifiedReturn(line, submitted, canExceed);
      if(line.version!==choice.expectedVersion)throw new HttpError(409,'RECEIPT_LINE_CHANGED','Une quantité, une condition ou un achat a changé. Relisez le reste à recevoir.');
      if((!line.articleId&&!line.offStockService)||!line.unit||!line.stockUnit)throw new HttpError(422,'RECEIPT_ARTICLE_REQUIRED','Complétez l’article et les unités de la ligne de commande avant réception.');
      if(line.offStockService&&(choice.destination||choice.supplierLotCode||choice.packs.length||choice.materialBars?.length))
        throw new HttpError(422,'RECEIPT_SERVICE_OFF_STOCK','Une prestation hors stock ne comporte ni lot, ni barres, ni destination de stock.');
      if (line.subcontractBillingMode === 'FLAT_FEE' &&
          (!Number.isSafeInteger(choice.quantity) || choice.quantity>line.remaining || line.treatmentCustody==null))
        throw new HttpError(409,'SUBCONTRACT_OVER_RETURN','Le retour doit compter des pièces entières dans la limite du solde expédié.');
      if(choice.quantity>line.remaining+0.000001&&(!canExceed||!choice.overReceiptReason||choice.overReceiptReason.length<3))
        throw new HttpError(403,'RECEIPT_OVER_DELIVERY_FORBIDDEN','Une sur-réception exige l’autorisation dédiée et une justification.');
      if (choice.packs.length && choice.traceability) throw new HttpError(422,'RECEIPT_TRACE_PACK','Renseignez les numéros sur chaque conditionnement.')
      if (line.requiredCertificate || line.treatmentReturn || line.type==='TRAITEMENT' || line.type==='MATIERE') {
        for (const entry of choice.packs.length ? choice.packs : [choice]) {
          requireTraceability(entry.traceability, line.requiredCertificate==='CERTIFICAT_MATIERE' || (!line.requiredCertificate && line.type==='MATIERE'))
        }
      }
      if (line.requiredCertificate) {
        await assertDraftReceiptCertificate(tx, receiptId, choice.lineId, line.requiredCertificate);
      }
      if(line.treatmentCustody != null && choice.quantity>line.treatmentCustody+0.000001)
        throw new HttpError(409,'SUBCONTRACT_OVER_RETURN','Le retour dépasse le solde de l’envoi en traitement.');
      if(line.stockManaged&&!line.treatmentReturn&&!choice.destination)throw new HttpError(422,'RECEIPT_DESTINATION_REQUIRED','Confirmez le magasin et l’emplacement de réception.');
      if(line.consumptionMode==='GLOBAL_PACK'&&!choice.packs.length)throw new HttpError(422,'RECEIPT_PACKS_REQUIRED','Identifiez séparément chaque palette ou conditionnement reçu.');
      groupedMaterialBarPortions(line,choice);
      if(choice.destination){
        const valid=(await tx.query('SELECT id FROM public.emplacements WHERE id=$1 AND magasin_id=$2::uuid',[choice.destination.emplacementId,choice.destination.magasinId])).rows[0];
        if(!valid)throw new HttpError(422,'RECEIPT_DESTINATION_INVALID','Cet emplacement n’appartient pas au magasin choisi.');
      }
    }
    // Lock the receipt's articles before the first lot takes the shared number counter.
    const articleIds = current.items.flatMap(line => line.articleId ? [line.articleId] : []);
    if (articleIds.length) {
      await tx.query("SELECT id FROM public.articles WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE", [articleIds]);
    }
    const labels: MaterialBarLabelGroup[] = [];
    const results:Array<{orderLineId:string;receiptLineId:string;quantity:number;isolatedQuantity?:number;lotId:string|null;lotCode:string|null;state:'STOCKED'|'QUALITY_PENDING'|'ACCEPTED_OFF_STOCK'}>=[];
    for(const submitted of body.lines){
      const expected=current.items.find(i=>i.id===submitted.lineId)!;
      const choice = separateUnidentifiedReturn(expected, submitted, canExceed);
      const portions=groupedMaterialBarPortions(expected,choice);
      for(const [index,portion] of portions.entries()){
        const created=await repoCreateLine(receiptId,{article_id:expected.articleId,designation:expected.designation,qty_received:portion.quantity,unite:expected.unit,
          supplier_lot_code:portion.supplierLotCode,commande_fournisseur_ligne_id:choice.lineId,notes:choice.isolateQuantity ? 'Hors stock · '+choice.isolateQuantity+' sans origine à rapprocher. '+choice.overReceiptReason : choice.overReceiptReason},audit,{client:tx,batchConfirmation:true});
        if(!created)throw new HttpError(409,'RECEIPT_LINE_NOT_CREATED','La ligne reçue n’a pas pu être enregistrée.');
        if (choice.isolateQuantity) {
          await processingEvent(tx, created.id, audit, "UNIDENTIFIED_RETURN_HELD", {
            supplierId: receipt.supplierId, orderLineId: choice.lineId, observed: submitted.quantity,
            identified: choice.quantity, isolated: choice.isolateQuantity, reason: choice.overReceiptReason,
          });
        }
        const traceability = (choice.packs[index] ?? choice).traceability
        if (traceability) await tx.query('UPDATE public.reception_fournisseur_lignes SET traceability=$2::jsonb WHERE id=$1::uuid',[created.id,traceability])
        if(choice.destination)await tx.query('UPDATE public.reception_fournisseur_lignes SET destination_magasin_id=$2::uuid,destination_emplacement_id=$3 WHERE id=$1::uuid',[created.id,choice.destination.magasinId,choice.destination.emplacementId]);
        if (expected.qualityRequired && portion.materialBars) {
          await processingEvent(tx, created.id, audit, RECEIPT_MATERIAL_BARS_CONFIRMED, { groups: portion.materialBars });
        }
        let lotId:string|null=null,lotCode:string|null=null;
        if(expected.stockManaged||expected.qualityRequired||expected.lotTracking){
          const lot=await repoCreateLotForLine(receiptId,created.id,{traceability,supplier_lot_code:portion.supplierLotCode},audit,tx);
          if(!lot?.lot_id)throw new HttpError(409,'RECEIPT_LOT_NOT_CREATED','Le lot reçu n’a pas pu être identifié.');
          lotId=lot.lot_id;lotCode=lot.lot_code;
          if(expected.consumptionMode==='GLOBAL_PACK')await tx.query('UPDATE public.lots SET is_consumable_pack=true WHERE id=$1::uuid',[lotId]);
          if (expected.flowContext?.material?.barToCut && !expected.qualityRequired && lot.receipt_quality_required !== false)
            throw new HttpError(409,"BAR_RECEIPT_POLICY_CHANGED","Les conditions de réception ont changé. Actualisez le bon avant de le confirmer.");
          if(!expected.qualityRequired && !expected.flowContext?.material?.barToCut){
            await tx.query(`INSERT INTO public.consumable_receipt_admissions(receipt_line_id,lot_id,quantity,unit,created_by) VALUES($1::uuid,$2::uuid,$3,$4,$5)`,[created.id,lotId,portion.quantity*expected.coefficient,expected.stockUnit,audit.user_id]);
            await tx.query("UPDATE public.lots SET lot_status='LIBERE',lot_status_note='Admission directe selon la politique de réception figée sur la commande.',updated_at=now() WHERE id=$1::uuid",[lotId]);
          }
        }
        if(expected.stockManaged&&!expected.qualityRequired){
          const installed=await lockMaterialReceiptRecipientsTx(tx,created.id);
          const posted=await repoCreateStockReceiptLocked(tx,installed,receiptId,created.id,{qty:portion.quantity,dst_magasin_id:choice.destination!.magasinId,dst_emplacement_id:choice.destination!.emplacementId,
            unite:expected.unit!,notes:`Réception ${receipt.number} · BL confirmé`,...(portion.materialBars?{material_bars:portion.materialBars}:{})},audit,`${body.idempotencyKey}:${choice.lineId}:${index}`);
          if(!posted)throw new HttpError(409,'RECEIPT_STOCK_NOT_POSTED','L’entrée en stock n’a pas pu être enregistrée.');
          if (!posted.idempotent_replay && posted.materialBarLabels) labels.push(...posted.materialBarLabels);
        }
        if(expected.toolId&&!expected.qualityRequired)await postToolReceiptTx(tx,receiptId,created.id,portion.quantity,audit);
        results.push({orderLineId:choice.lineId,receiptLineId:created.id,quantity:portion.quantity,...(choice.isolateQuantity?{isolatedQuantity:choice.isolateQuantity}:{}),lotId,lotCode,state:expected.qualityRequired?'QUALITY_PENDING':expected.stockManaged||expected.toolId?'STOCKED':'ACCEPTED_OFF_STOCK'});
      }
    }
    await tx.query("UPDATE public.receptions_fournisseurs SET confirmation_state='CONFIRMED',confirmation_key=$2::uuid,confirmed_at=now(),confirmed_by=$3,updated_at=now(),updated_by=$3 WHERE id=$1::uuid",[receiptId,body.idempotencyKey,audit.user_id]);
    for (const result of results) {
      if (!current.items.find(item => item.id === result.orderLineId)?.treatmentReturn) continue;
      const context = await readReceiptSubcontract(tx, result.receiptLineId);
      const candidates = context?.options.filter(origin => origin.available > 0) ?? [];
      if (candidates.length !== 1 || candidates[0].available < result.quantity || candidates[0].outstanding < result.quantity) continue;
      const version = (await tx.query<{ processing_version: number }>(
        "SELECT processing_version FROM public.reception_fournisseur_lignes WHERE id=$1::uuid", [result.receiptLineId])).rows[0].processing_version;
      await bindReceiptSubcontractTx(tx, receiptId, result.receiptLineId, { idempotencyKey: randomUUID(), expectedVersion: version,
        origins: [{ issueEventId: candidates[0].issue_event_id, quantity: result.quantity }] }, audit);
    }
    await closeFullyStockedMaterialReceipt(tx, receiptId, audit);
    const surplus=await readOffStockSurplusTx(tx,results.filter(r=>{const l=current.items.find(l=>l.id===r.orderLineId)!;return !l.stockManaged&&!l.toolId&&!l.offStockService;}).map(r=>r.receiptLineId));
    applied?.(labels);
    return {id:receiptId,number:receipt.number,state:'CONFIRMED' as const,documentIds,lines:results.map(r=>({...r,unallocatedOffStock:surplus.get(r.receiptLineId)??null}))};
  });
}
