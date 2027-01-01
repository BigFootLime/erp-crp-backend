import {readSharedBlankSummary, readSharedLink} from './shared-blank.repository';
import { openingOperation } from '../domain/material-opening-operation';
import {mixedBarStep} from '../domain/mixed-bar-cut';
import {cutShortfallWithinTolerance} from '../domain/operation-readiness';
import {lotProperties} from '../../stock/repository/heat-lot'
import { readActiveMaterialPurchaseNeedsTx, readMaterialPurchaseOrderIdsTx } from '../../commande-fournisseur/repository/material-purchasing.repository';
import {readPlanningSupplyStates} from '../../planning/repository/planning-supply-state';
import type {PoolClient} from "pg";
import {readOperationalLotQualityEligibility} from "../../qualite/repository/quality-operational-gate.repository";
import type {MaterialLotVerification,MaterialSupplier} from "../validators/of-material.validators";
import pool from "../../../config/database";
import {HttpError} from "../../../utils/httpError";
import {withRealtimeOutboxTransaction} from "../../../shared/realtime/realtime-outbox-transaction";
import {materialWorkflowEnabled,readMaterialDossiersTx,type DossierDb} from "./of-dossier.repository";
import {evaluateOfPreparation,preparationAudit} from "./production-preparation.repository";
import type {AuditContext} from "./production.repository";
import {materialPropertiesFingerprint,coverageFingerprint,materialRequirementForPieces,wholeBlankCountForPieces,materialReservedCapacity,proposeMaterialCoverage,planMaterialPurchase,quantity,type MaterialNeed,type MaterialLot,type MaterialRequirements,type DebitRule} from "../domain/of-material";
import {physicalMaterialInventoryBlockers} from '../domain/of-material-bars';
import {readMaterialBarCoverageTx} from './material-bar-coverage.repository';
import {readFutureMaterialSupplyTx,futureSupplyCompatibility,futureSupplyRequirementsMatch} from './material-future-supply.repository';
import {readCustomerMaterialCallsByOrderTx} from './customer-material-read.repository';
import {readMaterialDebitsByOrderTx} from './material-debit-history.repository';
import {materialCarryBlockers} from '../domain/material-reconciliation';
import {readMaterialOriginPoliciesTx} from './of-material-policy.repository';
import {readMaterialReservationAvailabilityTx} from './material-reservation-availability.repository';
import {assertMaterialOriginLimit,missingPhysicalMaterial} from '../domain/of-material-policy';
import {materialPurchasePreparations} from '../domain/purchase-preparation';
import {readPurchasePreparationsTx,savePurchasePreparationsTx} from './purchase-preparation.repository';
import {fetchFournisseurMini,assertFournisseurCommandable} from '../../commande-fournisseur/repository/commande-fournisseur.repository';
import {firstMachiningOperationForPrecutStock,frozenCuttingOperations,isPrecutUnitRule,proposeMaterialConfiguration} from '../domain/material-configuration-proposal';
import {readMaterialConfigurationDefaults,readMaterialReferencesTx} from './material-configuration-defaults.repository';
import {readWipMaterialOpeningByOrderTx} from '../wip-material-opening/wip-material-opening.repository';
import { readMaterialOrderFactsTx } from './material-order-facts.repository';
import {applyReceivedBarProfile, applyReceiptMaterialObservationsTx} from './receipt-material-observations.repository';

import { preferredMaterial } from "../domain/material-alternatives";

const emptyRequirements=():MaterialRequirements=>({grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualChecks:[]});
type Purchase={id:string;alternative_article_ids?:string[];article_id:string|null;nom?:string;designation?:string;quantite:number;unite_prix:string|null;fournisseur_id:string|null;pu_achat?:number|null;type_achat:string;gamme_operation_id?:string|null;phase?:number|null;longueur_mm?:number|null;quantite_brut_mm?:number|null;quantite_pieces?:number|null};
export type NeedConfiguration={operationId:string;requirements:MaterialRequirements;supplyMode:"PURCHASE"|"CUSTOMER";debitRule:DebitRule;allowPartial:boolean;supplierId:string|null;destinationId:string|null};
export type Candidate=MaterialLot&{oldCustomerOpening?:boolean;oldOwnerConsistent?:boolean;magasinId:string;emplacementId:number;version:string;properties:Record<string,unknown>;propertiesHash:string;qualityControlId:string|null;qualityExplanation:string[];documents:Array<{id:string;label:string;receptionId:string}>};
const cuttingForPurchase=(purchase:Purchase,finishedPieces:number)=>{
  const longueurCoupeMm=Number(purchase.longueur_mm),piecesParBrut=Number(purchase.quantite_pieces);
  const nombreBruts=wholeBlankCountForPieces(finishedPieces,piecesParBrut);
  if(nombreBruts===null)return null;
  const cut=Number.isFinite(longueurCoupeMm)&&longueurCoupeMm>0?longueurCoupeMm:null;
  return {longueurCoupeMm:cut,piecesParBrut,brutsParPiece:1/piecesParBrut,nombreBruts,longueurTotaleMm:cut===null?null:quantity(nombreBruts*cut)};
};

async function readCoveragePage(tx: DossierDb, ids: readonly number[]) {
  const dossier = await readMaterialDossiersTx(tx, ids);
  const facts = await readMaterialOrderFactsTx(tx, ids);
  const customerCalls = await readCustomerMaterialCallsByOrderTx(tx, ids);
  const debits = await readMaterialDebitsByOrderTx(tx, ids);
  const opening = await readWipMaterialOpeningByOrderTx(tx, ids);
  const readOrigins = await readMaterialOriginPoliciesTx(tx, ids);
  const references = await readMaterialReferencesTx(tx);
  return (id: number) => ({
    dossier: dossier(id), ...facts(id), customerCalls: customerCalls(id), debits: debits(id),
    openingMaterial: opening(id), readOrigins, references,
  });
}

export async function readMaterialCoverageTx(tx:DossierDb, ofId:number, previewConfiguration: boolean | 'launch-quantity' = false) {
  const page = await readCoveragePage(tx, [ofId]);
  return projectOrderTx(tx, ofId, page, previewConfiguration, true);
}

/** Keep at most one page of ledger input and one OF's stock candidates in memory. */
export async function* readMaterialCoverageByOrderTx(tx: DossierDb, ofIds: readonly number[]) {
  const pageSize = 48;
  for (let offset = 0; offset < ofIds.length; offset += pageSize) {
    const ids = ofIds.slice(offset, offset + pageSize);
    const page = await readCoveragePage(tx, ids);
    for (const id of ids) yield await projectOrderTx(tx, id, page, false);
  }
}

async function projectOrderTx(
  tx: DossierDb, ofId: number, page: Awaited<ReturnType<typeof readCoveragePage>>,
  previewConfiguration: boolean | 'launch-quantity', includeDebitVersions = false,
) {
  const { dossier, of, saved, destinations, reconciliations, debitAdjustments,
    reservations, promises, customerCalls, debits, openingMaterial, readOrigins, references } = page(ofId);
  const cutPurchases=previewConfiguration==='launch-quantity'||(of.purchases as Purchase[]).some(p=>p.alternative_article_ids?.length) ? await readActiveMaterialPurchaseNeedsTx(tx,ofId) : [];
  // Only new supplier-owned subcontract definitions can change a draft's needs.
  // Frozen OFs continue to use their signed technical preparation evidence.
  const exclusions = of.supplier_draft
    ? (await evaluateOfPreparation(tx,ofId)).sources.supplier_manufacturing_exclusions : undefined;
  const purchases=(of.purchases as Purchase[]).filter(p=>p.type_achat==="MATIERE" && !exclusions?.purchases.includes(p.id));
  const destinationByNeed=new Map(destinations.map(d=>[d.source_need_id,d.target_need_id]));
  const effectiveNeed=(id:string|null)=>id?destinationByNeed.get(id)??id:null;
  // Opening facts are evidence of material already consumed before CERP.
  // They deliberately are not stock movements, reservations or debit rows.
  // Key by immutable technical source so the virtual need already exposes its
  // consumed opening material before the normal configuration creates its row.
  const openingConsumedBySource=new Map<string,number>();
  for(const opening of openingMaterial)
    openingConsumedBySource.set(opening.sourceRef,(openingConsumedBySource.get(opening.sourceRef)??0)+opening.consumed);
  // Corrections carry negative yields. Do not transfer a tolerance to another technical revision.
  const goodByNeed=new Map(debitAdjustments.map(d=>[d.need_id,d.good]));
  const adjustmentsByNeed=new Map<string,number>();
  for(const d of debitAdjustments){const id=effectiveNeed(d.need_id)!;adjustmentsByNeed.set(id,(adjustmentsByNeed.get(id)??0)+d.adjustment);}
  const articleIds=[...new Set(purchases.flatMap(p=>p.article_id?[p.article_id,...(p.alternative_article_ids??[])]:[]))];
  const futureSupplies=articleIds.length ? await readFutureMaterialSupplyTx(tx,articleIds) : [];
  const defaults=await readMaterialConfigurationDefaults(tx,articleIds,dossier.operations.map(o=>o.id),references);
  const draftOperations=!of.hash&&of.revision?(await tx.query<{id:string;phase:number;label:string;sourceId:string;type_operation:string|null}>(
    `SELECT p.id::text,p.phase,p.designation AS label,p.id::text AS "sourceId",p.type_operation
     FROM public.pieces_techniques_operations p WHERE p.gamme_id=(
       SELECT id FROM public.gammes WHERE piece_technique_version_id=$1::uuid AND (id=$2::uuid OR is_current)
       ORDER BY (id=$2::uuid) DESC NULLS LAST,created_at DESC,id LIMIT 1
     ) AND NOT (p.id=ANY($3::uuid[])) ORDER BY p.phase,p.id`,[of.revision,of.technical_preparation?.selected_gamme_id ?? null,exclusions?.operations ?? []])).rows:[];
  const cuttingOperations=of.hash
    ? frozenCuttingOperations(dossier.operations,defaults.operations,of.frozen_operations)
    : draftOperations.filter(op=>op.type_operation==='DECOUPE');
  const cuttingOperationIds=cuttingOperations.map(op=>op.id);
  const firstMachining = of.hash ? firstMachiningOperationForPrecutStock(dossier.operations, of.frozen_operations) : undefined;
  const articles=defaults.articles;
  const lots=articleIds.length ? (await tx.query<Candidate>(`SELECT l.id::text,b.id::text AS "batchId",l.article_id::text AS "articleId",l.lot_code AS code,a.unite AS unit,l.lot_status AS quality,
    GREATEST(0,LEAST(b.qty_total-b.qty_reserved-b.qty_depreciated,s.qty_total-s.qty_reserved-s.qty_depreciated))::float8 AS available,s.id::text AS "stockLevelId",GREATEST(0,s.qty_total-s.qty_reserved-s.qty_depreciated)::float8 AS "levelAvailable",
    COALESCE(l.received_at::text,l.created_at::text) AS "receivedAt",COALESCE(w.stock_scope,l.stock_scope) AS "stockScope",
    l.material_properties->>'grade' AS grade,l.material_properties->>'condition' AS condition,
    (SELECT COALESCE(sum(GREATEST(0,physical.qty_total-physical.qty_depreciated)),0)::float8 FROM public.stock_batches physical WHERE physical.lot_id=l.id) AS "physicalQuantity",
    (l.origin_stock_scope='OLD' AND l.source_scope='OLD' AND l.stock_scope='OLD'
        AND a.article_category='matiere' AND a.is_active
        AND (l.client_proprietaire_id IS NULL OR m.client_proprietaire_id IS NULL OR l.client_proprietaire_id=m.client_proprietaire_id)) AS "oldOwnerConsistent",
      COALESCE(l.client_proprietaire_id,m.client_proprietaire_id) AS "ownerClientId",COALESCE(l.material_properties->'dimensions','{}') AS dimensions,
    COALESCE(l.material_properties->'certificates','[]') AS certificates,false AS "manualVerified",COALESCE(l.material_properties,'{}'::jsonb) AS properties,
    e.magasin_id::text AS "magasinId",e.id::bigint::int AS "emplacementId",concat_ws(':',l.updated_at,s.updated_at,b.qty_reserved,b.qty_total) AS version
    FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id JOIN public.lots l ON l.id=b.lot_id
    JOIN public.articles a ON a.id=l.article_id LEFT JOIN public.articles_matiere m ON m.article_id=a.id
    LEFT JOIN public.warehouses w ON w.id=s.warehouse_id
    JOIN public.emplacements e ON e.location_id=s.location_id WHERE l.article_id=ANY($1::uuid[]) AND b.qty_total>0
    ORDER BY l.received_at NULLS LAST,l.created_at,l.id,b.id`,[articleIds])).rows : [];
  const qualityByLot=new Map<string,{available:number;blocks:string[];explanation:string[];controlId:string|null;opening?:boolean}>();
  for(const lot of lots){
    if(!qualityByLot.has(lot.id)){
      try{
        const decision=await readOperationalLotQualityEligibility({client:tx,lotId:lot.id,qty:lots.filter(l=>l.id===lot.id).reduce((sum,l)=>sum+l.available,0),unit:lot.unit,purpose:"RESERVE"});
        qualityByLot.set(lot.id,{opening:Boolean(decision.evidence.historical_opening_movement_id),available:decision.available,blocks:decision.eligibility.blocks.filter(b=>b.code!=="QTY_NOT_RELEASED"||decision.available===0).map(b=>`${b.message} ${b.expected_action}`),explanation:decision.eligibility.blocks.map(b=>`${b.message} ${b.expected_action}`),controlId:decision.evidence.control_ids[0]??null});
      }catch(error){if(!(error instanceof HttpError)||error.status>=500)throw error;qualityByLot.set(lot.id,{available:0,blocks:[error.message],explanation:[error.message],controlId:null});}
    }
    const decision=qualityByLot.get(lot.id)!;
    // Only the canonical gate can prove a posted opening with no receipt or subsequent quality decision.
    // Use existing article properties for missing profile data, never overwrite a measured dimension.
    const source = articles.find(item=>item.id===lot.articleId);
    if (decision.opening && !decision.blocks.length && lot.oldOwnerConsistent && lot.stockScope==="OLD"
        && lot.ownerClientId && lot.ownerClientId===of.client_id && source?.active_material) {
      lot.oldCustomerOpening=true;
      if (!lot.grade?.trim()) lot.grade = source.grade;
      if (!lot.condition?.trim()) lot.condition = source.condition;
      const dimensions = {...lot.dimensions};
      for (const key of ["diametre_mm","largeur_mm","epaisseur_mm"] as const) {
        const value=source[key];
        if (dimensions[key] == null && value !== null && Number.isFinite(value) && value > 0) dimensions[key]=value;
      }
      lot.dimensions=dimensions;
    }
    delete lot.oldOwnerConsistent;
    lot.qualityAvailable=decision.available;lot.qualityBlocks=decision.blocks;lot.qualityExplanation=decision.explanation;lot.qualityControlId=decision.controlId;
  }
  await applyReceiptMaterialObservationsTx(tx, lots);
  const documents=lots.length ? (await tx.query(`WITH RECURSIVE ancestry(lot_id,ancestor_id) AS(
    SELECT id,id FROM public.lots WHERE id=ANY($1::uuid[])
    UNION SELECT a.lot_id,e.parent_lot_id FROM ancestry a JOIN public.stock_lot_genealogy_edges e ON e.child_lot_id=a.ancestor_id
      JOIN public.production_material_remnants r ON r.lot_id=e.child_lot_id AND r.stock_movement_id=e.stock_movement_id)
    SELECT DISTINCT a.lot_id::text,d.id::text,COALESCE(d.label,d.original_name) AS label,d.reception_id::text AS "receptionId",d.sha256
    FROM public.reception_fournisseur_documents d JOIN public.reception_fournisseur_lignes rl ON rl.reception_id=d.reception_id AND(d.reception_line_id IS NULL OR d.reception_line_id=rl.id)
    JOIN ancestry a ON a.ancestor_id=rl.lot_id WHERE d.removed_at IS NULL AND d.document_type='CERTIFICAT_MATIERE' ORDER BY 2`,[lots.map(l=>l.id)])).rows : [];
  for(const lot of lots){
    lot.documents=documents.filter(d=>d.lot_id===lot.id);
    lot.propertiesHash=materialPropertiesFingerprint({articleId:lot.articleId,unit:lot.unit,ownerClientId:lot.ownerClientId,properties:lot.properties});
    const evidence=lot.properties.certificate_evidence;
    lot.certificates=Array.isArray(evidence)?evidence.filter(e=>lot.documents.some(d=>d.id===e.documentId)).map(e=>e.label):[];
  }
  const checks=saved.length ? (await tx.query(`SELECT need_id::text,lot_id::text,requirements_hash,lot_properties_hash,manual_checks_confirmed FROM public.of_material_lot_checks WHERE need_id=ANY($1::uuid[])`,[saved.map(n=>n.id)])).rows : [];
  const catalogs=articleIds.length ? (await tx.query(`SELECT id::text,article_id::text,fournisseur_id::text,reference_fournisseur,delai_jours,unite,unite_stock,coef_conversion::float8,prix_unitaire::float8,devise,moq::float8,lot_achat::float8,updated_at::text
    FROM public.fournisseur_catalogue WHERE article_id=ANY($1::uuid[]) AND actif AND(valid_from IS NULL OR valid_from<=current_date) AND(valid_to IS NULL OR valid_to>=current_date) ORDER BY updated_at DESC,id`,[articleIds])).rows : [];
  const usedLegacy=new Set<string>();
  const groups=purchases.map(primary=>{
    const alternatives=primary.alternative_article_ids??[];
    const original=articles.find(a=>a.id===primary.article_id);
    const existing=saved.find(n=>n.source_ref===primary.id&&n.technical_version_id===of.revision&&!n.superseded_at);
    // Never redirect a confirmed definition, a cut reservation, a historical opening or an order.
    const pinned=existing?.article_id
      ?? reservations.find(r=>!r.material_need_id&&(r.cut_source_ref
        ? r.cut_source_ref===primary.id&&r.cut_version_id===of.revision
        : r.article_id===primary.article_id&&!usedLegacy.has(r.id)))?.article_id
      ?? promises.find(b=>!b.material_need_id&&b.besoin_ref===primary.id)?.article_id
      ?? cutPurchases.find(item=>item.snapshot.sourceRef===primary.id)?.snapshot.articleId
      ?? (openingConsumedBySource.has(primary.id)?primary.article_id:null);
    const permitted=alternatives.filter(id=>{
      const alternate=articles.find(a=>a.id===id);
      return alternate?.active_material && alternate.unite?.toUpperCase()===original?.unite?.toUpperCase()
        && alternate.client_proprietaire_id===original?.client_proprietaire_id
        && (!alternate.client_proprietaire_id||alternate.client_proprietaire_id===of.client_id);
    });
    const ids=alternatives.length&&pinned&&[primary.article_id,...alternatives].includes(pinned)
      ? [pinned as string] : [primary.article_id,...permitted];
    return ids.map(articleId=>{
    const p=articleId===primary.article_id?primary:{...primary,article_id:articleId,fournisseur_id:null,pu_achat:null,designation:undefined,nom:undefined};
    const row=saved.find(n=>n.source_ref===p.id&&n.technical_version_id===of.revision&&!n.superseded_at);
    const article=articles.find(a=>a.id===p.article_id);
    const proposal=proposeMaterialConfiguration(p,article,cuttingOperations,of.client_id);
    const openingOperationId = openingOperation(openingMaterial, p, dossier.operations,
      proposal.debitRule, dossier.quantity, proposal.requirements.ownerClientId);
    const precutOperationId = !openingOperationId && firstMachining && !article?.source_bar_length_mm && isPrecutUnitRule(proposal.debitRule)
      ? firstMachining.id : null;
    const configurationProposal = openingOperationId
      ? {...proposal, operationId: openingOperationId, sources: ["Consommation déjà constatée à la reprise de l’OF"]}
      : precutOperationId
      ? {...proposal, operationId: precutOperationId, sources: [...proposal.sources, "Bruts unitaires déjà découpés"]}
      : proposal;
    const proposed=(previewConfiguration||alternatives.length>0)&&!row&&(configurationProposal.operationId||previewConfiguration==='launch-quantity'||alternatives.length>0)&&configurationProposal.debitRule?.form!=='SHEET'?configurationProposal:null;
    // Recorded ownership takes precedence over the purchase default, even
    // before the operator confirms the dimensions and stock rule.
    const ownerPolicy=article?.client_proprietaire_id
      ? article.client_proprietaire_id===of.client_id ? "CUSTOMER" as const : "DIFFERENT_CUSTOMER" as const
      : null;
    const ownerConflict=ownerPolicy==="DIFFERENT_CUSTOMER" || !!(ownerPolicy && row &&
      (row.supply_mode!=="CUSTOMER" || row.requirements.ownerClientId!==of.client_id || row.supplier_id));
    const requirements=row?.requirements??proposed?.requirements??{...emptyRequirements(),ownerClientId:proposal.requirements.ownerClientId};
    const debitRule=row?.debit_rule??proposed?.debitRule??null;
    const operationId=row?row.operation_id:configurationProposal.operationId;
    const operation=[...dossier.operations,...draftOperations].find(op=>op.id===operationId)??null;
    const attached=reservations.filter(r=>effectiveNeed(r.material_need_id)===row?.id||!r.material_need_id&&r.article_id===p.article_id&&(r.cut_source_ref ? r.cut_source_ref===p.id&&r.cut_version_id===of.revision : !usedLegacy.has(r.id)));
    attached.filter(r=>!r.material_need_id).forEach(r=>usedLegacy.add(r.id));
    const expected=promises.filter(b=>effectiveNeed(b.material_need_id)===row?.id||!b.material_need_id&&b.besoin_ref===p.id);
    const customer=customerCalls.filter(c=>c.need_id===row?.id&&c.status!=='CANCELLED');
    let required=Number(p.quantite)*dossier.quantity;
    // Before methods confirm the proposal, a complete PT cutting yield is still
    // authoritative enough to reserve whole blanks. Keep every legacy line and
    // every confirmed/reserved rule on its current path.
    if(debitRule)required=materialRequirementForPieces(debitRule,dossier.quantity);
    else if(configurationProposal.debitRule?.piecesPerBlank !== undefined && configurationProposal.debitRule.form!=="SHEET")
      required=materialRequirementForPieces(configurationProposal.debitRule,dossier.quantity);
    const consumptionAdjustment=row?.id?adjustmentsByNeed.get(row.id)??0:0;
    required=quantity(Math.max(0,required+consumptionAdjustment));
    const physical=attached.filter(r=>r.status==="ACTIVE"&&r.unexpired).reduce((sum,r)=>sum+Math.max(0,r.qty_reserved-r.qty_consumed),0);
    const openingConsumed=openingConsumedBySource.get(p.id)??0;
    const consumed=attached.reduce((sum,r)=>sum+(r.status==="CONSUMED"?r.qty_reserved:r.qty_consumed),0)+openingConsumed;
    const mixed=row && mixedBarStep(saved.filter(n=>!n.superseded_at&&n.technical_version_id===of.revision&&n.operation_id===row.operation_id).map(n=>n.debit_rule));
    const targetBlanks=mixed ? dossier.quantity : debitRule?.form==='BAR' ? wholeBlankCountForPieces(dossier.quantity,debitRule.piecesPerBlank??1) : null;
    const shortfallAccepted=!!row && consumed>0 && targetBlanks!==null &&
      cutShortfallWithinTolerance(targetBlanks,goodByNeed.get(row.id)??0);
    const need:MaterialNeed={key:p.id,articleId:p.article_id,unit:row?.unit??proposed?.debitRule?.stockUnit??p.unite_prix??article?.unite??null,required,requirements,
      reserved:physical,consumed,expected:expected.reduce((sum,b)=>sum+Math.max(0,b.assigned-b.received),0)+customer.reduce((sum,c)=>sum+Math.max(0,c.quantity-c.received),0),receivedBlocked:expected.reduce((sum,b)=>sum+Math.max(0,b.received-b.transferred),0)+customer.reduce((sum,c)=>sum+Math.max(0,c.received-c.transferred),0)};
    const blockers:string[]=[];
    if(ownerConflict)blockers.push(ownerPolicy==="DIFFERENT_CUSTOMER"
      ? "Cette matière appartient à un autre client. Vérifiez l’article dans la définition matière de l’OF."
      : "Cette matière appartient au client. Confirmez à nouveau son origine dans « Définir la matière ».");
    if(!of.hash)blockers.push("Valider et figer la définition technique de cet OF.");
    if(!row?.specification_reviewed_at)blockers.push("Confirmer les exigences et l’opération consommatrice.");
    if(!operation)blockers.push(cuttingOperationIds.length
      ?"Choisir l’opération de découpe qui consomme la matière."
      :"Aucune opération de type Découpe. Vérifier la gamme puis revalider le dossier de l’OF.");
    else if(row&&consumed===0&&!cuttingOperationIds.includes(operation.id)&&
      !(operation.id===precutOperationId&&isPrecutUnitRule(row.debit_rule)))
      blockers.push("Rattacher la matière à la phase de découpe ou confirmer le brut prédécoupé sur la première phase d’usinage.");
    if(!need.articleId)blockers.push("Renseigner l’article matière dans la définition technique.");
    if(!need.unit||need.unit.toUpperCase()!==article?.unite?.toUpperCase())blockers.push("Compléter l’unité de stock et la règle de conversion.");
    if(expected.some(p=>p.unite?.trim().toUpperCase()!==need.unit?.trim().toUpperCase()))blockers.push("Vérifier la conversion des approvisionnements déjà affectés à ce besoin.");
    const choice=of.technical_preparation?.material_supplier_choices?.[p.id];
    const currentChoice=choice?.version===of.revision?choice:null;
    const supplierId=ownerPolicy ? null : currentChoice?currentChoice.supplierId??null:row?row.supplier_id:p.fournisseur_id;
    const catalog=catalogs.find(c=>c.article_id===p.article_id&&c.fournisseur_id===supplierId&&(
      c.unite===need.unit&&(!c.coef_conversion||c.coef_conversion===1) ||
      article?.source_bar_length_mm&&c.unite_stock===need.unit&&/^barres?$/i.test(c.unite.trim())
    ));
    const purchaseUnit=catalog?.unite??need.unit;
    const price=catalog?.prix_unitaire??(supplierId&&supplierId===p.fournisseur_id&&p.unite_prix===purchaseUnit?p.pu_achat:null)??null;
    const openPurchase=cutPurchases.find(item=>item.snapshot.sourceRef===p.id);
    return {...need,primaryArticleId:primary.article_id,alternativeArticleIds:alternatives,traceability:article?.traceability??null,openPurchase:openPurchase?{id:openPurchase.id,status:openPurchase.status,quantity:openPurchase.snapshot.quantity,
      assigned:openPurchase.snapshot.assigned,unit:openPurchase.snapshot.unit,updatedAt:openPurchase.updatedAt}:null,id:row?.id??null,designation:p.designation??p.nom??article?.code??"Matière à définir",articleCode:article?.code??null,articleUnit:article?.unite??null,
      operationId:operation?.id??null,operationLabel:operation?.label??null,ownerPolicy,ownerConflict,
      supplyMode:ownerPolicy ? "CUSTOMER" as const : row?.supply_mode??configurationProposal.supplyMode,allowPartial:row?.allow_partial??false,
      debitRule,reviewed:!ownerConflict && !!row?.specification_reviewed_at,supplierId,destinationId:currentChoice?currentChoice.destinationId??null:row?.destination_id??null,
      catalog,price,currency:catalog?.devise??"EUR",blockers,reservations:attached,promises:expected,
      sourceBarLengthMm:article?.source_bar_length_mm??null,
      configurationProposal, precutOperationId, openingOperationId,
      cutting:cuttingForPurchase(p,dossier.quantity),
      rowVersion:row?.row_version??null,consumptionAdjustment,openingConsumed,shortfallAccepted,
      consumptionOrigins:openingConsumed>0?["CUTOVER_OPENING" as const]:[]};
    });
  });
  const originPolicy=await readOrigins(ofId,lots.map(l=>l.id));
  const barArticles=new Set(groups.flat().filter(n=>n.debitRule?.form==='BAR'||previewConfiguration==='launch-quantity'&&n.sourceBarLengthMm).map(n=>n.articleId));
  const barInventories=await readMaterialBarCoverageTx(tx,lots.filter(l=>barArticles.has(l.articleId)).map(l=>l.batchId));
  for (const lot of lots) {
    const unitProfile=lot.properties.received_unit_profile;
    if (lot.ownerClientId && lot.ownerClientId===of.client_id && unitProfile && typeof unitProfile==="object") {
      const frozen=unitProfile as Record<string,unknown>;
      applyReceivedBarProfile(lot,frozen,[]);
      const length=frozen.longueur_mm;
      if (lot.dimensions.longueur_mm==null && typeof length==="number" && Number.isFinite(length) && length>0) {
        lot.dimensions.longueur_mm=length;
      }
    }
    if (!barArticles.has(lot.articleId)) continue;
    const inventory = barInventories[lot.batchId];
    lot.barInventory = inventory;
    const profile = lot.properties.received_bar_profile;
    if (inventory?.status === "CONFIRMED" && profile && typeof profile === "object") {
      applyReceivedBarProfile(lot, profile as Record<string, unknown>, inventory.bars);
    }
  }
  // Per-need checks are never generalized to another reference or revision.
  const remaining=new Map(lots.map(l=>[l.batchId,l.available]));
  const remainingQuality=new Map(lots.map(l=>[l.id,l.qualityAvailable??0]));
  const remainingLevels=new Map(lots.filter(l=>l.stockLevelId).map(l=>[l.stockLevelId!,l.levelAvailable!]));
  const proposedOrigins=new Set(originPolicy.usedOrigins);
  const proposedBarAvailability=new Map<string,number>();
  const coverage=groups.map(group=>{
    const choices=group.map(source=>({...source,...(source.debitRule?.form==='BAR'||previewConfiguration==='launch-quantity'&&source.sourceBarLengthMm?{barInventories}:{})}));
    // Separate remnants on different bars cannot be combined to make one more blank.
    for (const choice of choices) {
      if (choice.shortfallAccepted) {
        choice.required = Math.min(choice.required, quantity(choice.consumed + materialReservedCapacity(choice)));
      }
    }
    const [first]=choices;
    const individual=previewConfiguration==='launch-quantity';
    const candidates=lots.map(l=>({...l,available:individual?l.available:remaining.get(l.batchId)??0,qualityAvailable:individual?l.qualityAvailable:remainingQuality.get(l.id)??0,levelAvailable:individual?l.levelAvailable:l.stockLevelId?remainingLevels.get(l.stockLevelId):undefined,manualVerified:checks.some(c=>c.need_id===first.id&&c.lot_id===l.id&&c.requirements_hash===coverageFingerprint(first.requirements)&&c.lot_properties_hash===l.propertiesHash&&c.manual_checks_confirmed)}));
    const need=preferredMaterial(choices,candidates,{maximumLots:originPolicy.maximumLots,usedOrigins:proposedOrigins,originsByLot:originPolicy.originsByLot},proposedBarAvailability);
    const proposal=proposeMaterialCoverage([need],candidates,{maximumLots:originPolicy.maximumLots,
      usedOrigins:proposedOrigins,originsByLot:originPolicy.originsByLot},proposedBarAvailability)[0];
    for(const s of proposal.selections){remainingQuality.set(s.lotId,quantity((remainingQuality.get(s.lotId)??0)-s.quantity));remaining.set(s.batchId,quantity((remaining.get(s.batchId)??0)-s.quantity));const levelId=lots.find(l=>l.batchId===s.batchId)?.stockLevelId;if(levelId)remainingLevels.set(levelId,quantity((remainingLevels.get(levelId)??0)-s.quantity));}
    const blockers=[...need.blockers,...physicalMaterialInventoryBlockers(need),
      ...(proposal.purchaseRequiresBarReview?['Vérifiez les barres du stock existant avant de préparer un achat.']:[])];
    const { problem, ...purchase } = planMaterialPurchase(proposal.purchaseMissing,need.unit,need.sourceBarLengthMm,need.catalog);
    if(problem)blockers.push(problem);
    const expectedPurchases=futureSupplies.filter(s=>s.articleId===need.articleId).map(s=>{
      const reasons=futureSupplyCompatibility(need,s);
      return {...s,reasons,automatic:reasons.length===0&&futureSupplyRequirementsMatch(need.requirements,s)};
    });
    return {...need,...proposal,blockers,futureSupplies:expectedPurchases,purchase};
  });
  const historicalNeeds=saved.filter(n=>!coverage.some(current=>current.id===n.id)).map(n=>{
    const attached=reservations.filter(r=>effectiveNeed(r.material_need_id)===n.id),expected=promises.filter(p=>effectiveNeed(p.material_need_id)===n.id);
    const calls=customerCalls.filter(c=>c.need_id===n.id&&c.status!=='CANCELLED');
    const openingConsumed=openingConsumedBySource.get(n.source_ref)??0;
    const consumed=attached.reduce((sum,r)=>sum+Number(r.status==='CONSUMED'?r.qty_reserved:r.qty_consumed),0)+openingConsumed;
    const identity={articleId:n.article_id,unit:n.unit,supplyMode:n.supply_mode,requirements:n.requirements,debitRule:n.debit_rule,operationId:n.operation_id,consumed};
    return {...n,required_qty:Number(n.required_qty),consumed,reserved:attached.filter(r=>r.status==='ACTIVE'&&r.unexpired).reduce((sum,r)=>sum+Math.max(0,r.qty_reserved-r.qty_consumed),0),
      expected:expected.reduce((sum,p)=>sum+Math.max(0,p.assigned-p.received),0)+calls.reduce((sum,c)=>sum+Math.max(0,c.quantity-c.received),0),
      receivedBlocked:expected.reduce((sum,p)=>sum+Math.max(0,p.received-p.transferred),0)+calls.reduce((sum,c)=>sum+Math.max(0,c.received-c.transferred),0),
      reservations:attached,promises:expected,customerCalls:calls,openingConsumed,
      targets:coverage.filter(t=>t.id).map(t=>({id:t.id!,designation:t.designation,required:t.required,blockers:[...t.blockers,...materialCarryBlockers(identity,t)]}))};
  });
  const previousNeeds=historicalNeeds.filter(n=>!reconciliations.some(r=>r.previous_need_id===n.id));
  const ledger = {...(purchases.some(p=>p.alternative_article_ids?.length)?{purchases}:{}),...(cutPurchases.length?{cutPurchases}:{}),saved,reservations,promises,lots,checks,catalogs,documents,futureSupplies,customerCalls,debitAdjustments,debits,openingMaterial,destinations,reconciliations,originPolicy,defaults,draftOperations,barInventories};
  const debitVersions: Record<string,string> = {};
  if (includeDebitVersions && dossier.executionStatus === "EN_COURS" && dossier.status === "COMPLETE") {
    const active = dossier.operations.filter(op => op.status === "RUNNING" && saved.some(n => n.operation_id === op.id));
    if (active.length) {
      const inventory = coverageFingerprint(ledger);
      for (const source of active) {
        // Only a later, non-material phase transitioning TODO → RUNNING
        // is neutral to a debit. Keep every slot, resource, close, cancellation,
        // revision, source reservation, physical bar and quality decision.
        const operations = dossier.operations.map(op =>
          op.phase > source.phase && op.status === "RUNNING" && !saved.some(n => n.operation_id === op.id)
            ? { ...op, status: "TODO" } : op);
        debitVersions[source.id] = coverageFingerprint({ operation:source.id, inventory,
          dossier:dossier.debitFacts, client:of.client_id, operations });
      }
    }
  }
  return {enabled:true as const,ofId,number:dossier.number,quantity:dossier.quantity,dossierStatus:dossier.status,executionStatus:dossier.executionStatus,technicalVersion:of.revision as string|null,
    technicalHash:of.hash as string|null,clientId:of.client_id as string|null,operations:dossier.operations,cuttingOperationIds,originPolicy,references:defaults.references,
    version:coverageFingerprint({dossier:dossier.version,...ledger}), ...(Object.keys(debitVersions).length ? {debitVersions} : {}),needs:coverage,customerCalls,debits,
    previousNeeds,
    retainedNeeds:historicalNeeds.filter(n=>reconciliations.some(r=>r.previous_need_id===n.id&&r.disposition==='KEEP_SEPARATE')),reconciliations};
}

// The procurement editors need these lists. Planning only needs the ledger above.
export async function readMaterialTx(tx:DossierDb,ofId:number,previewConfiguration: boolean | 'launch-quantity' = false){
  const material = await readMaterialCoverageTx(tx, ofId, previewConfiguration);
  const preparation = await readPurchasePreparationsTx(tx, materialPurchasePreparations(material), ofId, 'MATIERE');
  return {...material, purchasePreparations:preparation.items, purchasePreparationsSyncRequired:preparation.requiresSync,
    suppliers:(await tx.query("SELECT id::text,COALESCE(nom,raison_sociale) AS name FROM public.fournisseurs WHERE actif IS NOT FALSE ORDER BY COALESCE(nom,raison_sociale)")).rows,
    destinations:(await tx.query("SELECT id::text,COALESCE(code,code_magasin) AS name FROM public.magasins ORDER BY COALESCE(code,code_magasin)")).rows};
}
type MaterialPhysicalCoverage={ready:boolean;checkedAt:string;blockers:string[];needs:ReturnType<typeof missingPhysicalMaterial>};
export async function getOfMaterial(ofId:number):Promise<(Awaited<ReturnType<typeof readMaterialTx>>&{physicalCoverage?:MaterialPhysicalCoverage;sharedBlank?:Awaited<ReturnType<typeof readSharedBlankSummary>>})|{enabled:false}>{
  const tx=await pool.connect();
  try{
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if(!await materialWorkflowEnabled(tx)){await tx.query("COMMIT");return {enabled:false as const};}
    const material=await readMaterialTx(tx,ofId);
    const sharedBlank=await readSharedBlankSummary(tx,ofId);
    const availability=await readMaterialReservationAvailabilityTx(tx,material);
    const needs=missingPhysicalMaterial(material.needs.map(need=>({...need,
      usableReserved:availability.get(need.key)?.usable??0,
      blockers:[...need.blockers,...(availability.get(need.key)?.blockers??[])]})));
    const blockers:string[]=[];
    if(material.previousNeeds.length)blockers.push("Rapprocher les engagements de l’ancienne définition matière.");
    try{assertMaterialOriginLimit(material.originPolicy,[]);}
    catch(error){if(!(error instanceof HttpError)||error.status>=500)throw error;blockers.push(error.message);}
    const physicalCoverage={ready:needs.length===0&&blockers.length===0,needs,blockers,checkedAt:new Date().toISOString()};
    await tx.query("COMMIT");
    return {...material,physicalCoverage,...(sharedBlank ? {sharedBlank} : {})};
  }
  catch(error){await tx.query("ROLLBACK");throw error;}finally{tx.release();}
}
export async function materialCommand<T>(ofId:number,type:string,body:{expectedVersion:string;idempotencyKey:string;sourceRef?:string;operationId?:string},audit:AuditContext,action:(tx:PoolClient,current:Awaited<ReturnType<typeof readMaterialTx>>)=>Promise<T>,authorizeTransaction?:(tx:PoolClient)=>Promise<void>){
  return withRealtimeOutboxTransaction(await pool.connect(),async tx=>{
    // Station adapters recheck and lock their live identity even on a replay.
    await authorizeTransaction?.(tx);
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    await tx.query("SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",[ofId]);
    if(!await materialWorkflowEnabled(tx))throw new HttpError(409,"MATERIAL_WORKFLOW_DISABLED","Le parcours matière n’est pas activé.");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[body.idempotencyKey]);
    const hash=coverageFingerprint({ofId,type,body});
    const replay=(await tx.query("SELECT * FROM public.of_material_commands WHERE idempotency_key=$1::uuid",[body.idempotencyKey])).rows[0];
    if(replay){if(replay.payload_hash!==hash||replay.actor_id!==audit.user_id)throw new HttpError(409,"IDEMPOTENCY_KEY_REUSED","Cette action a déjà été utilisée avec un autre contenu.");return replay.response as T;}
    const producer=(await tx.query<{producer_of_id:number}>(`SELECT c.producer_of_id::bigint::int
      FROM public.production_consolidation_allocations a JOIN public.production_consolidations c ON c.id=a.consolidation_id
      WHERE a.source_of_id=$1 AND a.state='ACTIVE' AND c.state='ACTIVE'`,[ofId])).rows[0];
    if(producer)throw new HttpError(409,'OF_COVERED_BY_CONSOLIDATION','La matière de cet OF est suivie dans son OF de regroupement.',
      {producerOfId:producer.producer_of_id});
    const current=await readMaterialTx(tx,ofId);
    const reviewedDebit = type === "DEBIT" && body.operationId
      && current.debitVersions?.[body.operationId] === body.expectedVersion;
    if(!reviewedDebit && current.version!==body.expectedVersion)throw new HttpError(409,"MATERIAL_COVERAGE_CHANGED","Le stock, le dossier ou un achat a changé. Actualisez la proposition avant de confirmer.");
    const response=await action(tx,current);
    await preparationAudit(tx,audit,ofId,`production.of.material.${type.toLowerCase()}`,{request:type==='CUSTOMER_MAIL'?{idempotencyKey:body.idempotencyKey}:body});
    await tx.query("INSERT INTO public.of_material_commands(idempotency_key,actor_id,of_id,command_type,payload_hash,response) VALUES($1::uuid,$2,$3,$4,$5,$6::jsonb)",[body.idempotencyKey,audit.user_id,ofId,type,hash,JSON.stringify(response)]);
    return response;
  });
}

export async function saveMaterialConfigurationTx(tx:PoolClient,ofId:number,technicalVersion:string,technicalHash:string,
  need:{key:string;articleId:string|null;designation:string},configuration:NeedConfiguration,total:number,actor:AuditContext['user_id'],reviewed=true){
    if (need.articleId) {
      // Re-read and lock the article for both explicit edits and cut-plan reservations.
      const owner=(await tx.query<{owner:string|null;client:string|null}>(`
        SELECT m.client_proprietaire_id::text AS owner,o.client_id::text AS client
        FROM public.articles_matiere m CROSS JOIN public.ordres_fabrication o
        WHERE m.article_id=$1::uuid AND o.id=$2 FOR SHARE OF m`,[need.articleId,ofId])).rows[0];
      if (owner?.owner && (owner.client!==owner.owner || configuration.supplyMode!=="CUSTOMER"
        || configuration.requirements.ownerClientId!==owner.owner || configuration.supplierId)) {
        throw new HttpError(422,"MATERIAL_ARTICLE_CUSTOMER_OWNED",owner.client!==owner.owner
          ? "Cette matière appartient à un autre client. Choisissez un article compatible avec l’OF."
          : "Cette matière appartient au client. Confirmez l’origine « Fournie par le client » sans fournisseur.");
      }
    }
    await tx.query(`INSERT INTO public.of_material_needs(of_id,source_ref,technical_version_id,technical_hash,operation_id,article_id,designation,required_qty,unit,supply_mode,requirements,specification_reviewed_at,specification_reviewed_by,debit_rule,allow_partial,supplier_id,destination_id,created_by,updated_by)
      VALUES($1,$2,$3::uuid,$4,$5::uuid,$6::uuid,$7,$8,$9,$10,$11::jsonb,CASE WHEN $17 THEN now() END,CASE WHEN $17 THEN $12::integer END,$13::jsonb,$14,$15::uuid,$16::uuid,$12,$12)
      ON CONFLICT(of_id,technical_version_id,source_ref) WHERE superseded_at IS NULL DO UPDATE SET operation_id=EXCLUDED.operation_id,required_qty=EXCLUDED.required_qty,unit=EXCLUDED.unit,supply_mode=EXCLUDED.supply_mode,requirements=EXCLUDED.requirements,specification_reviewed_at=EXCLUDED.specification_reviewed_at,specification_reviewed_by=EXCLUDED.specification_reviewed_by,debit_rule=EXCLUDED.debit_rule,allow_partial=EXCLUDED.allow_partial,supplier_id=EXCLUDED.supplier_id,destination_id=EXCLUDED.destination_id,row_version=of_material_needs.row_version+1,updated_at=now(),updated_by=EXCLUDED.updated_by`,
      [ofId,need.key,technicalVersion,technicalHash,configuration.operationId,need.articleId,need.designation,total,configuration.debitRule.stockUnit,configuration.supplyMode,JSON.stringify(configuration.requirements),actor,JSON.stringify(configuration.debitRule),configuration.allowPartial,configuration.supplierId,configuration.destinationId,reviewed]);
    await tx.query(`UPDATE public.stock_reservations r SET material_need_id=n.id FROM public.of_material_needs n
      WHERE n.of_id=$1 AND n.source_ref=$2 AND n.technical_version_id=$3 AND n.superseded_at IS NULL
      AND r.of_id=n.of_id AND r.article_id=n.article_id AND r.material_need_id IS NULL
      AND to_jsonb(r)->>'cut_source_ref'=n.source_ref::text AND to_jsonb(r)->>'cut_version_id'=n.technical_version_id::text`,[ofId,need.key,technicalVersion]);
}

export async function linkUnassignedMaterialPurchasesTx(tx:PoolClient,ofId:number,sourceRef:string,technicalVersion:string,orderIds:string[],audit:AuditContext,allocationIds?:string[]){
  const ids=[...new Set([...orderIds,...await readMaterialPurchaseOrderIdsTx(tx,ofId,sourceRef,technicalVersion)])];
  if(ids.length){
      const linked=await tx.query<{id:string}>(`UPDATE public.commande_fournisseur_ligne_besoin b SET material_need_id=n.id FROM public.of_material_needs n,public.commande_fournisseur_ligne l WHERE n.of_id=$1 AND n.source_ref=$2 AND n.technical_version_id=$3::uuid AND n.superseded_at IS NULL AND b.besoin_of_id=n.of_id AND b.besoin_ref=n.source_ref AND b.besoin_type='OF_MATERIAL' AND b.material_need_id IS NULL AND NOT b.annule AND l.id=b.ligne_id AND l.commande_id=ANY($4::uuid[]) AND l.article_id=n.article_id AND upper(btrim(COALESCE(l.unite_stock,l.unite)))=upper(btrim(n.unit))
        AND ($5::uuid[] IS NULL OR b.id=ANY($5)) RETURNING b.id::text`,[ofId,sourceRef,technicalVersion,ids,allocationIds??null]);
      if(linked.rowCount)await preparationAudit(tx,audit,ofId,'production.material.forecast-allocation.linked',{sourceRef,allocation_ids:linked.rows.map(r=>r.id)});
    }
}

export async function configureOfMaterial(ofId:number,sourceRef:string,body:{expectedVersion:string;idempotencyKey:string;configuration:NeedConfiguration},audit:AuditContext){
  return materialCommand(ofId,"CONFIGURE",{...body,sourceRef},audit,async(tx,current)=>{
    const need=current.needs.find(n=>n.key===sourceRef),c=body.configuration;
    if(!need||!current.technicalVersion||!current.technicalHash)throw new HttpError(409,"MATERIAL_DEFINITION_REQUIRED","La matière doit être définie dans la version technique figée.");
    if(!current.operations.some(o=>o.id===c.operationId))throw new HttpError(422,"MATERIAL_OPERATION_INVALID","Choisissez une opération de cet OF.");
    const shared = await readSharedLink(tx, ofId);
    if (shared && (ofId !== shared.base_of_id || c.operationId !== shared.shared_blank.source_cut ||
        materialPropertiesFingerprint(c.debitRule) !== materialPropertiesFingerprint(shared.shared_blank.source_rule)))
      throw new HttpError(409, "SHARED_BLANK_RULE_CHANGED",
        "Cette découpe alimente deux OF. Conservez sa phase et son rendement ou revoyez le lien entre les OF avant de les planifier.");
    const hasDebit=need.consumed>0||current.debits.some(d=>d.sources.some((s:{reservationId:string})=>need.reservations.some(r=>r.id===s.reservationId)));
    if(hasDebit&&need.id&&(c.operationId!==need.operationId||materialPropertiesFingerprint(c.debitRule)!==materialPropertiesFingerprint(need.debitRule)||c.supplyMode!==need.supplyMode||materialPropertiesFingerprint(c.requirements)!==materialPropertiesFingerprint(need.requirements)))
      throw new HttpError(409,'MATERIAL_DEBIT_DEFINITION_FROZEN','Un débit est déjà tracé : son opération, sa conversion, ses exigences et son origine sont conservées. Faites traiter la modification des pièces déjà fabriquées par les méthodes et la qualité.');
    const confirmedPrecut = c.operationId === need.precutOperationId && isPrecutUnitRule(c.debitRule);
    const opening = !need.id && need.openingOperationId ? need.configurationProposal : null;
    if (opening && (c.operationId !== need.openingOperationId || c.supplyMode !== opening.supplyMode ||
        c.requirements.ownerClientId !== opening.requirements.ownerClientId || c.allowPartial ||
        c.debitRule.form !== opening.debitRule?.form || c.debitRule.stockUnit !== opening.debitRule.stockUnit ||
        c.debitRule.unitsPerBlank !== opening.debitRule.unitsPerBlank || c.debitRule.kerfPerBlank !== opening.debitRule.kerfPerBlank ||
        (c.debitRule.piecesPerBlank ?? 1) !== (opening.debitRule.piecesPerBlank ?? 1) ||
        materialRequirementForPieces(c.debitRule, current.quantity) !== need.openingConsumed))
      throw new HttpError(409, 'MATERIAL_OPENING_MISMATCH',
        'La matière a déjà été consommée. Conservez la phase, l’origine et la quantité de la reprise.');
    if(!opening&&!current.cuttingOperationIds.includes(c.operationId)&&!confirmedPrecut&&!(hasDebit&&need.id&&c.operationId===need.operationId))
      throw new HttpError(422,'MATERIAL_CUTTING_OPERATION_REQUIRED','Choisissez une phase Découpe ou une première phase d’usinage compatible avec des bruts prédécoupés unitaires.');
    if(current.customerCalls.some(call=>call.need_id===need.id&&call.status!=='CANCELLED')&&(c.supplyMode!=='CUSTOMER'||c.requirements.ownerClientId!==need.requirements.ownerClientId))
      throw new HttpError(409,'CUSTOMER_MATERIAL_CALL_ACTIVE','Un appel client existe : conservez son propriétaire et son origine, ou annulez l’appel non réceptionné avant de modifier la fourniture.');
    if(c.supplyMode==="CUSTOMER"&&(!current.clientId||c.requirements.ownerClientId!==current.clientId))throw new HttpError(422,"MATERIAL_OWNER_REQUIRED","La matière fournie par le client doit conserver ce client propriétaire.");
    if(c.supplyMode==="PURCHASE"&&c.requirements.ownerClientId)throw new HttpError(422,"MATERIAL_OWNER_INVALID","La matière achetée par CERP ne peut pas utiliser les lots appartenant à un client.");
    const article=(await tx.query("SELECT unite FROM public.articles WHERE id=$1::uuid",[need.articleId])).rows[0];
    if(!article||c.debitRule.stockUnit!==article.unite)throw new HttpError(422,"MATERIAL_STOCK_UNIT_REQUIRED","La conversion doit aboutir à l’unité de stock de l’article.");
    const total=materialRequirementForPieces(c.debitRule,current.quantity);
    const before={operationId:need.operationId,requirements:need.requirements,supplyMode:need.supplyMode,debitRule:need.debitRule,allowPartial:need.allowPartial,supplierId:need.supplierId,destinationId:need.destinationId};
    const hasCommitments=need.reserved+need.consumed+need.expected+need.receivedBlocked>0;
    if(need.id&&hasCommitments&&materialPropertiesFingerprint(before)!==materialPropertiesFingerprint(c))
      await tx.query("UPDATE public.of_material_needs SET superseded_at=now(),updated_at=now(),updated_by=$2 WHERE id=$1::uuid AND superseded_at IS NULL",[need.id,audit.user_id]);
    await saveMaterialConfigurationTx(tx,ofId,current.technicalVersion,current.technicalHash,need,c,total,audit.user_id);
    await tx.query(`UPDATE public.ordres_fabrication SET technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object('material_supplier_choices',COALESCE(technical_preparation->'material_supplier_choices','{}'::jsonb)||jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1`,[ofId,sourceRef,JSON.stringify({version:current.technicalVersion,supplierId:c.supplierId,destinationId:c.destinationId})]);
    const supply=(await readPlanningSupplyStates(tx,[ofId])).get(ofId)?.entries.find(e=>e.kind==='MATIERE'&&e.sourceRef===sourceRef);
    await linkUnassignedMaterialPurchasesTx(tx,ofId,sourceRef,current.technicalVersion,supply?.orders.map(o=>o.id)??[],audit);
    return readMaterialTx(tx,ofId);
  });
}

export async function prepareOfMaterialPurchases(ofId:number,body:{expectedVersion:string;idempotencyKey:string},audit:AuditContext){
  return materialCommand(ofId,'PREPARE_PURCHASES',body,audit,async(tx,current)=>{
    if(['TERMINE','CLOTURE','ANNULE'].includes(current.executionStatus))throw new HttpError(409,'MATERIAL_OF_CLOSED','Cet OF est terminé ou annulé ; ses préparations restent consultables.');
    if(current.dossierStatus!=='COMPLETE')throw new HttpError(409,'MATERIAL_DOSSIER_REQUIRED','Validez le dossier avant d’enregistrer les achats de matière.');
    await savePurchasePreparationsTx(tx,current.purchasePreparations,'MATIERE',ofId,current.version,audit);
    return readMaterialTx(tx,ofId);
  });
}

export async function chooseOfMaterialSupplier(ofId:number,sourceRef:string,body:MaterialSupplier,audit:AuditContext){
  return materialCommand(ofId,'CHOOSE_SUPPLIER',{...body,sourceRef},audit,async(tx,current)=>{
    if(['TERMINE','CLOTURE','ANNULE'].includes(current.executionStatus))throw new HttpError(409,'MATERIAL_OF_CLOSED','Cet OF est terminé ou annulé ; ses préparations restent consultables.');
    if(current.dossierStatus!=='COMPLETE')throw new HttpError(409,'MATERIAL_DOSSIER_REQUIRED','Validez le dossier avant de choisir le fournisseur pour cet OF.');
    const need=current.needs.find(n=>n.key===sourceRef);
    if(!need||need.supplyMode!=='PURCHASE')throw new HttpError(409,'MATERIAL_DEFINITION_REQUIRED','Choisissez un besoin de matière achetée pour cet OF.');
    if(!current.suppliers.some(s=>s.id===body.supplierId))throw new HttpError(422,'MATERIAL_SUPPLIER_INVALID','Choisissez un fournisseur actif.');
    assertFournisseurCommandable(await fetchFournisseurMini(tx,body.supplierId));
    if(body.destinationId&&!current.destinations.some(d=>d.id===body.destinationId))throw new HttpError(422,'MATERIAL_DESTINATION_INVALID','Choisissez un magasin existant.');
    if(body.destinationId!==need.destinationId&&need.reserved+need.consumed+need.expected+need.receivedBlocked>0)
      throw new HttpError(409,'MATERIAL_DESTINATION_COMMITTED','Des engagements existent déjà dans ce magasin. Rapprochez-les avant de changer de destination.');
    await tx.query(`UPDATE public.ordres_fabrication SET technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object('material_supplier_choices',COALESCE(technical_preparation->'material_supplier_choices','{}'::jsonb)||jsonb_build_object($2::text,$3::jsonb)),updated_at=now(),updated_by=$4 WHERE id=$1`,[ofId,sourceRef,JSON.stringify({version:current.technicalVersion,supplierId:body.supplierId,destinationId:body.destinationId}),audit.user_id]);
    await tx.query(`UPDATE public.of_material_needs SET supplier_id=$2::uuid,destination_id=$3::uuid,
      updated_by=$4,updated_at=now(),row_version=row_version+1 WHERE id=$1::uuid`,[need.id,body.supplierId,body.destinationId,audit.user_id]);
    const live=await readMaterialTx(tx,ofId);
    await savePurchasePreparationsTx(tx,live.purchasePreparations,'MATIERE',ofId,live.version,audit);
    return readMaterialTx(tx,ofId);
  });
}

export async function verifyOfMaterialLot(ofId:number,sourceRef:string,body:MaterialLotVerification,audit:AuditContext){
  return materialCommand(ofId,"VERIFY_LOT",{...body,sourceRef},audit,async(tx,current)=>{
    const need=current.needs.find(n=>n.key===sourceRef);
    const candidate=need?.candidates.find(c=>c.lot.batchId===body.batchId);
    if(!need?.id||!candidate)throw new HttpError(409,"MATERIAL_LOT_NOT_FOUND","Préparez le besoin et choisissez un lot de cet article.");
    const lot=candidate.lot as Candidate;
    await tx.query("SELECT id FROM public.lots WHERE id=$1::uuid FOR UPDATE",[lot.id]);
    if((await readMaterialTx(tx,ofId)).version!==current.version)throw new HttpError(409,"MATERIAL_COVERAGE_CHANGED","Le lot ou la préparation a changé. Actualisez avant de vérifier.");
    if(body.certificates.some(c=>!lot.documents.some(d=>d.id===c.documentId)))throw new HttpError(422,"MATERIAL_CERTIFICATE_DOCUMENT_REQUIRED","Chaque certificat doit correspondre à un document matière actif de la réception de ce lot.");
    if(lot.properties.traceability && body.traceability)throw new HttpError(409,"MATERIAL_TRACE_ALREADY_SET","Les numéros du lot sont déjà enregistrés.")
    const initialTrace=lot.properties.traceability?{}:await lotProperties(tx,lot.articleId,'matiere',lot.ownerClientId??null,lot.code,body.traceability)
    if(initialTrace.traceability)await tx.query(
      "UPDATE public.reception_fournisseur_lignes SET traceability=$2::jsonb,crp_lot_code=$3,updated_at=now(),updated_by=$4 WHERE lot_id=$1::uuid AND traceability IS NULL",
      [lot.id,initialTrace.traceability,initialTrace.crp_lot_code,audit.user_id])
    const properties={...lot.properties,...initialTrace,grade:body.grade,condition:body.condition,dimensions:body.dimensions,certificate_evidence:body.certificates,certificates:body.certificates.map(c=>c.label)};
    await tx.query("UPDATE public.lots SET material_properties=$2::jsonb,updated_at=now(),updated_by=$3 WHERE id=$1::uuid",[lot.id,JSON.stringify(properties),audit.user_id]);
    const propertiesHash=materialPropertiesFingerprint({articleId:lot.articleId,unit:lot.unit,ownerClientId:lot.ownerClientId,properties});
    await tx.query(`INSERT INTO public.of_material_lot_checks(need_id,lot_id,requirements_hash,evidence,decided_by,lot_properties_hash,manual_checks_confirmed)
      VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7)
      ON CONFLICT(need_id,lot_id,requirements_hash) DO UPDATE SET evidence=EXCLUDED.evidence,decided_by=EXCLUDED.decided_by,decided_at=now(),lot_properties_hash=EXCLUDED.lot_properties_hash,manual_checks_confirmed=EXCLUDED.manual_checks_confirmed`,
      [need.id,lot.id,coverageFingerprint(need.requirements),body.evidence,audit.user_id,propertiesHash,body.manualRequirementsChecked]);
    await preparationAudit(tx,audit,ofId,"production.of.material.lot_verified",{lotId:lot.id,needId:need.id,oldProperties:lot.properties,properties,evidence:body.evidence});
    return readMaterialTx(tx,ofId);
  });
}
