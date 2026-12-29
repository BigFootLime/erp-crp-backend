import {assertMixedCutBatch} from '../domain/mixed-bar-cut';
import {randomUUID} from 'node:crypto';
import {HttpError} from '../../../utils/httpError';
import type {AuditContext} from './production.repository';
import type {MaterialDebit} from '../validators/of-material.validators';
import {materialCommand,readMaterialTx} from './of-material.repository';
import {readOperationReadinessTx} from './operation-readiness.repository';
import {lotCompatibility,quantity} from '../domain/of-material';
import {actualDebitBalance} from '../domain/material-debit-balance';
import {materialSourceYields} from '../domain/material-source-yield';
import {canRecordBarSurplus} from '../domain/operation-readiness';
import {MATERIAL_BAR_REUSABLE_MIN_MM} from '../../stock/domain/material-bars';
import {createMaterialRemnantTx} from '../../stock/repository/material-remnant.repository';
import {consumeMaterialReservationTx} from '../../stock/repository/partial-reservation-consumption.repository';
import {prepareMaterialBarDebitTx,applyMaterialBarDebitTx} from '../../stock/repository/material-bar-debit.repository';
import {assertOperationalLotQualityEligibility} from '../../qualite/repository/quality-operational-gate.repository';
import {repoDeclareQuantity} from './production-execution.repository';
import {releaseMaterialTransferTx} from './material-transfer.repository';
import type {PoolClient} from 'pg';

/** One owner for reservation consumption, stock posting, produced WIP and its
 * transfer proof. A failed declaration or transfer rolls back the whole debit. */
export async function debitOfMaterial(ofId:number,body:MaterialDebit,audit:AuditContext,station?:{
  authorizeTransaction:(tx:PoolClient)=>Promise<void>;
  resolvePointage:(tx:PoolClient)=>Promise<string>;
}){
  return materialCommand(ofId,'DEBIT',body,audit,async(tx,current)=>{
    let pointageId=await station?.resolvePointage(tx);
    if (body.pointageId && !station) {
      const active = await tx.query<{ id: string }>(
        `SELECT p.id::text FROM public.production_pointages p
         JOIN public.of_operations op ON op.id=p.operation_id AND op.of_id=p.of_id
         WHERE p.id=$1::uuid AND p.of_id=$2 AND p.operation_id=$3::uuid AND p.operator_user_id=$4
           AND p.status='RUNNING' AND p.activity_code='PRODUCTION' AND (op.machine_id IS NULL OR op.machine_id=p.machine_id)
         FOR SHARE OF p`, [body.pointageId, ofId, body.operationId, audit.user_id]);
      pointageId = active.rows[0]?.id;
    }
    if (body.pointageId && body.pointageId !== pointageId)
      throw new HttpError(409, 'MATERIAL_DEBIT_POINTAGE_CHANGED', 'Le pointage de découpe a changé. Actualisez le poste avant de confirmer.');
    const needs=current.needs.filter(n=>n.operationId===body.operationId);
    if(!current.technicalVersion||!needs.length||needs.some(n=>!n.id||!n.debitRule||n.blockers.length))
      throw new HttpError(409,'MATERIAL_DEBIT_PREPARATION_REQUIRED','Complétez les matières et les règles de débit de cette opération.');
    const sources=body.sources.map(source=>{
      const need=needs.find(n=>n.reservations.some(r=>r.id===source.reservationId));
      const reservation=need?.reservations.find(r=>r.id===source.reservationId);
      const candidate=need?.candidates.find(c=>c.lot.batchId===reservation?.stock_batch_id);
      if(!need||!reservation||!candidate)throw new HttpError(409,'MATERIAL_DEBIT_SOURCE_CHANGED','Une réservation ne couvre plus cette opération. Actualisez la matière.');
      return {source,need,reservation,candidate};
    });
    for(const lotId of [...new Set(sources.map(s=>s.candidate.lot.id))].sort())
      await assertOperationalLotQualityEligibility({client:tx,lotId,qty:0,purpose:'RESERVE'});
    if((await readMaterialTx(tx,ofId)).version!==current.version)
      throw new HttpError(409,'MATERIAL_COVERAGE_CHANGED','Un lot a changé pendant la préparation. Actualisez le débit.');
    for(const s of sources){
      await assertOperationalLotQualityEligibility({client:tx,lotId:s.candidate.lot.id,qty:0,unit:s.need.unit,purpose:'RESERVE'});
      // The canonical gate above has already checked this lot under its lock.
      const reasons=lotCompatibility(s.need,{...s.candidate.lot,qualityBlocks:[]});
      if(reasons.length)throw new HttpError(409,'MATERIAL_DEBIT_LOT_INCOMPATIBLE',reasons.join(' '));
    }
    const readiness=await readOperationReadinessTx(tx,ofId);
    const operation=readiness.operations.find(op=>op.id===body.operationId);
    if(!operation||operation.status!=='RUNNING'||(!operation.canStart&&!canRecordBarSurplus(operation)))
      throw new HttpError(409,'MATERIAL_DEBIT_OPERATION_NOT_STARTED','Démarrez cette opération et vérifiez ses prérequis avant de débiter.',{operation});
    const mixed=operation.blanks?.mixedCut;
  const count=body.good+body.scrap;
  if (mixed) assertMixedCutBatch(mixed.step,count,operation.remainingQuantity);
  const measured=needs.some(n=>n.debitRule?.form!=='UNIT');
    // An observed yield or bar surplus must never consume the outstanding
    // shortfall of a partially covered operation, even with a variance reason.
    if (operation.cuttingOperation && operation.partial && count > operation.availableQuantity) {
      const unit = mixed ? 'pièce' : 'brut';
      const available = operation.availableQuantity;
      throw new HttpError(409, 'MATERIAL_DEBIT_QUANTITY_EXCEEDED',
        `Couverture partielle. Déclarez au maximum ${available} ${unit}${available > 1 ? 's' : ''}, rebuts compris. Faites compléter la réservation pour la suite.`, { available });
    }
    const trackedBars = canRecordBarSurplus(operation) && sources.every(s => s.source.bars?.length);
    const capacity = mixed ? operation.availableQuantity : measured ? operation.maximumActualRemaining : operation.declarableQuantity;
    if (body.good + body.scrap > capacity && !(trackedBars && operation.quantityKind === 'POTENTIAL'))
      throw new HttpError(409,'MATERIAL_DEBIT_QUANTITY_EXCEEDED','La quantité dépasse le plafond autorisé pour cet OF.',{available:capacity});
    const limit = trackedBars ? operation.remainingQuantity : capacity;
    const surplus=Math.max(0,body.good+body.scrap-Math.floor(limit));
    if(surplus&&(!canRecordBarSurplus(operation)||body.scrap>Math.floor(limit)||sources.some(s=>!s.source.bars?.length)))
      throw new HttpError(409,'MATERIAL_DEBIT_QUANTITY_EXCEEDED','Les bruts déclarés dépassent la quantité utilisable.',{available:operation.availableQuantity});
    const remnants=body.remnants??[];
    const discarded=(source:MaterialDebit['sources'][number])=>quantity(source.bars?.reduce((sum,b)=>sum+(b.barClosure?.discardedQuantity??0),0)??source.barClosure?.discardedQuantity??0);
    for(const s of sources){
      if(s.source.bars&&(s.need.debitRule?.form!=='BAR'||s.need.unit?.trim().toLowerCase()!=='mm'||s.source.barClosure||remnants.some(r=>r.reservationId===s.source.reservationId)))
        throw new HttpError(422,'MATERIAL_BAR_DEBIT_INVALID','Renseignez le débit sur les barres en millimètres ; le reliquat conservé reste sur sa barre.');
      if(s.need.debitRule?.form==='BAR'&&s.need.barInventories&&!s.source.bars?.length)
        throw new HttpError(409,'MATERIAL_BAR_DEBIT_REQUIRED','Scannez ou sélectionnez les barres à couper.');
    }
    for(const s of sources){
      if(!s.source.barClosure)continue;
      if(s.need.debitRule?.form!=='BAR'||s.need.unit?.toLowerCase()!=='mm')
        throw new HttpError(422,'MATERIAL_BAR_CLOSURE_INVALID','Le solde avec reliquat mesuré est réservé aux barres gérées en millimètres.');
      if(s.source.barClosure.discardedQuantity>=MATERIAL_BAR_REUSABLE_MIN_MM&&!s.source.barClosure.acknowledgedLargeRemainder)
        throw new HttpError(409,'MATERIAL_BAR_CLOSURE_WARNING','Le reliquat mesure 150 mm ou plus. Confirmez explicitement son solde ; celui-ci reste possible.');
    }
    const balances=needs.map(need=>({need,balance:actualDebitBalance({rule:need.debitRule!,blanks:mixed ? Math.ceil(count/(need.debitRule?.piecesPerBlank??1)) : count,varianceReason:body.varianceReason,
      sources:sources.filter(s=>s.need.id===need.id).map(s=>({id:s.source.reservationId,quantity:s.source.quantity,remnant:remnants.find(r=>r.reservationId===s.source.reservationId)?.quantity??0}))})}));
    const yields=needs.flatMap(need=>materialSourceYields({rule:need.debitRule!,good:body.good,scrap:body.scrap,varianceReason:body.varianceReason,requirePhysicalMinimum:surplus>0,
    piecesPerBlank:mixed ? need.debitRule?.piecesPerBlank??1 : undefined,
      sources:sources.filter(s=>s.need.id===need.id).map(s=>({id:s.source.reservationId,groupKey:s.candidate.lot.batchId,yield:s.source.yield,bars:s.source.bars,
        quantity:s.source.quantity-(remnants.find(r=>r.reservationId===s.source.reservationId)?.quantity??0)}))}));
    for(const remnant of remnants){
      const need=sources.find(s=>s.source.reservationId===remnant.reservationId)?.need;
      if(!need||!remnant.dimensions.longueur_mm||need.debitRule?.form==='SHEET'&&!remnant.dimensions.largeur_mm)
        throw new HttpError(422,'MATERIAL_REMNANT_DIMENSIONS_REQUIRED','Précisez la longueur de chaque chute et la largeur des chutes de tôle.');
    }
    const surplusCutLimits=surplus>0?new Map(needs.map(need=>[need.id!,quantity(surplus*(need.debitRule!.unitsPerBlank+need.debitRule!.kerfPerBlank))])):undefined;
    const physicalPlan=await prepareMaterialBarDebitTx(tx,sources.filter(s=>s.source.bars).map(s=>({reservationId:s.source.reservationId,
      batchId:s.candidate.lot.batchId,quantity:s.source.quantity,bars:s.source.bars!,...(surplus>0?{surplusNeedId:s.need.id!}:{})})),surplusCutLimits);
    const consumed=[];
    for(const s of [...sources].sort((a,b)=>a.source.reservationId.localeCompare(b.source.reservationId)))
      consumed.push({needId:s.need.id!,...await consumeMaterialReservationTx(tx,{...s.source,ofId,operationId:body.operationId,
        quantity:s.source.quantity+discarded(s.source),barDiscardAllowance:discarded(s.source),
        physicalBarDebit:physicalPlan.consumptions.get(s.source.reservationId),
        idempotencyKey:`${body.idempotencyKey}:${s.source.reservationId}`,reason:body.note},audit)});
    await applyMaterialBarDebitTx(tx,physicalPlan,{commandKey:body.idempotencyKey,actor:audit.user_id,reason:body.note,consumed});
    const debitId=randomUUID(),declarationId=randomUUID();
    // The deferred declaration FK allows the measured yield proof to exist
    // before the canonical declaration rechecks its material quantity credit.
    const mixedNote=mixed ? 'Découpe multi-matière · '+count+' pièce(s) · '+mixed.materials.map(m=>
    m.label+' '+Math.ceil(count/m.piecesPerBlank)+' brut(s) à '+m.piecesPerBlank+' pièce(s) par brut').join(' · ') : null;
  const surplusNote=surplus>0?`Surplus de découpe : ${surplus} brut(s) conforme(s) au-delà de la quantité prévue.`:null;
    await tx.query(`INSERT INTO public.production_material_debits(id,of_id,operation_id,technical_version_id,declaration_id,command_key,source_version,note,created_by,quantity_kind)
      VALUES($1::uuid,$2,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9,$10)`,[debitId,ofId,body.operationId,current.technicalVersion,declarationId,body.idempotencyKey,current.version,[body.note,body.varianceReason,surplusNote,mixedNote].filter(Boolean).join('\n'),audit.user_id,operation.quantityKind]);
    for(const s of consumed){const source=body.sources.find(source=>source.reservationId===s.reservationId)!;
      const observed=yields.find(y=>y.id===s.reservationId)!;
      const {need,balance}=balances.find(b=>b.need.id===s.needId)!;
    const rule=need.debitRule!;
    // Several holds can fund a single physical blank. The balance allocates
    // its nominal length once across holds, even if they split a bar.
    const planned=mixed?balance.sources.find(r=>r.id===s.reservationId)!.planned:
      quantity((observed.good+observed.scrap)*(rule.unitsPerBlank+rule.kerfPerBlank));
      await tx.query(`INSERT INTO public.production_material_debit_sources(debit_id,need_id,reservation_id,stock_movement_id,planned_qty,actual_qty,cut_qty,discarded_qty,bar_closed,extended_qty,yield_good,yield_scrap)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,$8,$9,$10,$11,$12)`,[debitId,s.needId,s.reservationId,s.stockMovementId,
      planned,s.quantity,source.quantity,discarded(source),Boolean(source.barClosure||source.bars?.some(b=>b.barClosure)),s.extendedQuantity??0,observed.good,observed.scrap]);
    }
    const declaration=await repoDeclareQuantity({transactionClient:tx,declarationId,idempotencyKey:body.idempotencyKey,audit,
      ...(surplus>0?{trackedBarDebitId:debitId}:{}),
      body:{of_id:ofId,operation_id:body.operationId,...(pointageId?{pointage_id:pointageId}:{}),qty_good:body.good,qty_scrap:body.scrap,qty_pending_control:0,qty_rework:0,
        scrap_reason_code:body.scrapReason,unite:'u',note:body.note}});
    const createdRemnants=[];
    for(const remnant of remnants){
      const result=await createMaterialRemnantTx(tx,{...remnant,ofId,note:[body.note,body.varianceReason].filter(Boolean).join('\n'),key:`${body.idempotencyKey}:remnant:${remnant.reservationId}`},audit);
      await tx.query(`INSERT INTO public.production_material_remnants(debit_id,source_reservation_id,lot_id,stock_movement_id,quantity,unit,dimensions,created_by)
        VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7::jsonb,$8)`,[debitId,remnant.reservationId,result.lotId,result.stockMovementId,result.quantity,result.unit,JSON.stringify(remnant.dimensions),audit.user_id]);
      createdRemnants.push(result);
    }
    if(body.successorOperationId&&(!surplus||body.good>surplus)){
      await releaseMaterialTransferTx(tx,{ofId,debitId,operationId:body.operationId,successorOperationId:body.successorOperationId,
        quantity:body.good-surplus,key:body.idempotencyKey,reason:body.note},audit);
    }
    const yieldsPerBlank=needs.map(need=>need.debitRule?.piecesPerBlank);
    const potentialPieces=surplus>0&&yieldsPerBlank.every((value):value is number=>value!==undefined&&Number.isFinite(value)&&value>0)
      ?Math.floor(surplus*Math.min(...yieldsPerBlank)+1e-9):null;
    const finishedPieces=potentialPieces!==null&&Number.isSafeInteger(potentialPieces)?potentialPieces:null;
    return {coverage:await readMaterialTx(tx,ofId),debitId,declarationId:declaration.id,consumed,remnants:createdRemnants,
      ...(surplus>0?{surplus:{good:surplus,scrap:0,finishedPieces}}:{})};
  },station?.authorizeTransaction);
}
