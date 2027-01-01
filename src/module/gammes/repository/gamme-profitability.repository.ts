import type { PoolClient } from 'pg';
import db from '../../../config/database';
import { HttpError } from '../../../utils/httpError';
import { findGammeEconomicQuantity, profitability } from '../domain/gamme-profitability';
import { catalogueNetHt } from '../../commande-fournisseur/domain/catalogue-line-pricing';
import { ofDocumentMaterialCutting } from '../../production/domain/of-document-technical-source';
import { purchaseMaterialBasisSql, type MaterialCostBasis } from '../../pieces-techniques/repository/purchase-material-basis.sql';

const money=(value:number)=>Math.round(value*100)/100;
const numeric=(value:unknown):number|null=>value===null||value===undefined?null:Number.isFinite(Number(value))?Number(value):null;

type Amount = number | string | null;
type OperationCost = {
 id: string; phase: number | null; type_operation: string; tp: Amount; tf_unit: Amount; qte: Amount; coef: Amount;
 taux_horaire: Amount; taux_horaire_source: string | null; prix_vente_horaire: Amount; devise: string;
};
type PurchaseCost = {
 id: string; designation: string | null; type_achat: string; quantite: Amount; unite_prix: string | null;
 longueur_mm: Amount; quantite_pieces: Amount; unit_price: Amount; forfait_ht: Amount; minimum_facturation_ht: Amount;
 material_cost_basis?: MaterialCostBasis | null;
};

async function readGammeProfitabilityDataTx(tx: Pick<PoolClient, 'query'>, gammeId: string) {
  const context=(await tx.query<{piece_id:string;version_id:string;prix_unitaire:string|null;ensemble:boolean}>(`SELECT p.id::text AS piece_id,g.piece_technique_version_id::text AS version_id,p.prix_unitaire,p.ensemble FROM public.gammes g JOIN public.piece_technique_versions v ON v.id=g.piece_technique_version_id JOIN public.pieces_techniques p ON p.id=v.piece_technique_id WHERE g.id=$1::uuid`,[gammeId])).rows[0];
  if(!context)throw new HttpError(404,'NOT_FOUND','Gamme introuvable.');
  const operations=(await tx.query<OperationCost>(`SELECT o.id::text,o.phase,o.type_operation,o.tp,o.tf_unit,o.qte,o.coef,o.taux_horaire,o.taux_horaire_source,o.prix_vente_horaire,COALESCE(cf.devise,'EUR') AS devise FROM public.pieces_techniques_operations o LEFT JOIN public.centres_frais cf ON cf.id=o.cf_id WHERE o.gamme_id=$1::uuid ORDER BY o.ordre,o.id`,[gammeId])).rows;
  const purchases=(await tx.query<PurchaseCost>(`SELECT id::text,designation,type_achat,${purchaseMaterialBasisSql} AS material_cost_basis,quantite,unite_prix,longueur_mm,quantite_pieces,CASE WHEN minimum_facturation_ht IS NOT NULL THEN COALESCE(prix,pu_achat) ELSE COALESCE(pu_achat,prix) END AS unit_price,forfait_ht,minimum_facturation_ht FROM public.pieces_techniques_achats WHERE piece_technique_id=$1::uuid AND piece_technique_version_id=$2::uuid ORDER BY id`,[context.piece_id,context.version_id])).rows;
  return { context, operations, purchases };
}

type GammeProfitabilityData = Awaited<ReturnType<typeof readGammeProfitabilityDataTx>>;

type ProfitabilityEvidence = GammeProfitabilityData & { missingEvidence?: string[] };

function evaluateGammeProfitability<GammeId extends string | null>(
  { context, operations, purchases, missingEvidence }: ProfitabilityEvidence, gammeId: GammeId, quantity: number,
) {
  const missing = [...missingEvidence ?? []];
  if(context.ensemble)missing.push('Coût des sous-ensembles non inclus dans cette gamme');
  if(!operations.length)missing.push('Aucune opération dans la gamme');
  const opMargins=operations.map(op=>{
   const hours=Number(op.tp??0)+Number(op.tf_unit??0)*Number(op.qte??1)*Number(op.coef??1)*quantity;
   const rate=op.taux_horaire_source&&op.taux_horaire_source!=='ABSENT'?numeric(op.taux_horaire):null;
   const cost=hours===0?0:rate===null?null:money(hours*rate);
   const selling=numeric(op.prix_vente_horaire);
   if(cost===null)missing.push(`Tarif de coût manquant · OP ${op.phase??'-'}`);
   if(['FRAISAGE','TOURNAGE'].includes(op.type_operation)&&Number(op.tf_unit??0)<=0)missing.push(`Temps unitaire à renseigner · OP ${op.phase??'-'}`);
   if(op.devise!=='EUR')missing.push(`Conversion de devise requise · OP ${op.phase??'-'}`);
   return {operation_id:op.id,quantity,hours,cost_rate:rate,selling_rate:selling,currency:op.devise,...profitability(selling===null?null:money(hours*selling),cost)};
  });
  const purchaseCosts=purchases.map(p=>{
   // PostgreSQL may return NUMERIC as text. Use the same dimensions as the frozen OF.
   const cutting = p.type_achat === 'MATIERE' ? ofDocumentMaterialCutting({
     longueur_mm: frozenAmount(p.longueur_mm),
     quantite_pieces: frozenAmount(p.quantite_pieces),
   }, quantity) : null;
   const unit=String(p.unite_prix??'').toUpperCase();
   let need=Number(p.quantite??0)*quantity;
   if (p.type_achat === 'MATIERE' && (unit === 'MM' || unit === 'M')) {
     if (cutting?.longueurTotaleMm == null) {
       missing.push(`Longueur ou rendement de coupe manquant · ${p.designation ?? p.id}`);
       need = NaN;
     } else {
       need = cutting.longueurTotaleMm / (unit === 'M' ? 1000 : 1);
     }
   } else if (unit === 'U' && cutting) {
     need = cutting.nombreBruts;
   }
   const price=numeric(p.unit_price);
   const basis = p.type_achat === 'MATIERE' ? p.material_cost_basis : null;
   if (basis) {
     const validNeed = Number.isFinite(need) && need > 0;
     if (!validNeed) missing.push(`Besoin de matière à vérifier · ${p.designation ?? p.id}`);
     if (basis === 'CHECK_OWNERSHIP') missing.push(`Vérifiez le client propriétaire du brut · ${p.designation ?? p.id}`);
     if (basis === 'CHECK_VALUE') missing.push(`Distinguez le prix d’achat de la valeur du brut confié · ${p.designation ?? p.id}`);
     return { purchase_id: p.id, quantity: validNeed ? need : null, unit, cutting, material_cost_basis: basis,
       cost: validNeed && basis === 'CUSTOMER_SUPPLIED' ? 0 : null };
   }
   const forfait = numeric(p.forfait_ht);
   const minimum = numeric(p.minimum_facturation_ht);
   const specialProcess = p.type_achat === 'TRAITEMENT';
   let cost = null;
   if (need === 0) cost = 0;
   else if (Number.isFinite(need)) {
    if (specialProcess && (forfait !== null || minimum !== null && price !== null))
     cost = catalogueNetHt(need, price ?? 0, forfait ?? 0, minimum ?? 0);
    else if (price !== null && price > 0) cost = money(need * price);
   }
   if(cost===null)missing.push(`Prix d'achat ou quantité manquant · ${p.designation??p.id}`);
   return {purchase_id:p.id,quantity:Number.isFinite(need)?need:null,unit,cost,cutting};
  });
  const labour=money(opMargins.reduce((sum,op)=>sum+(op.currency==='EUR'?(op.cost??0):0),0));
  const purchasesTotal=money(purchaseCosts.reduce((sum,p)=>sum+(p.cost??0),0));
  const sellingPrice=numeric(context.prix_unitaire);
  const partPrice=sellingPrice!==null&&sellingPrice>0?sellingPrice:null;
  if(partPrice===null)missing.push('Prix de vente de la pièce non renseigné');
  const allCostsKnown=missing.every(reason=>reason==='Prix de vente de la pièce non renseigné');
  return {gamme_id:gammeId,piece_id:context.piece_id,quantity,currency:'EUR',part_unit_price:partPrice,operation_cost:labour,purchase_cost:purchasesTotal,known_cost:money(labour+purchasesTotal),missing,
   global:profitability(partPrice===null?null:money(partPrice*quantity),allCostsKnown?money(labour+purchasesTotal):null),operations:opMargins,purchases:purchaseCosts,
   basis:'Réglage compté une fois pour le lot. Temps unitaire et achats appliqués à la quantité. Marge sur prix de vente HT. Hors frais non présents dans le dossier.'};
}

function costIsNonDecreasing({ operations, purchases }: GammeProfitabilityData): boolean {
 const nonNegative = (value: Amount) => Number.isFinite(Number(value ?? 0)) && Number(value ?? 0) >= 0;
 return operations.every(op => [op.tp, op.tf_unit, op.qte, op.coef, op.taux_horaire].every(nonNegative))
  && purchases.every(p => [p.quantite, p.unit_price, p.forfait_ht, p.minimum_facturation_ht].every(nonNegative));
}

function estimateGammeProfitability<GammeId extends string | null>(data: ProfitabilityEvidence, gammeId: GammeId, quantity: number,
 options?: { economicFrom?: number },
): ReturnType<typeof evaluateGammeProfitability<GammeId>> & { economic_quantity?: number | null } {
 const result = evaluateGammeProfitability(data, gammeId, quantity);
 if (options?.economicFrom === undefined) return result;

 const partPrice = result.part_unit_price;
 const economic_quantity = partPrice === null ? null : findGammeEconomicQuantity(
  options.economicFrom,
  candidate => (candidate === quantity ? result : evaluateGammeProfitability(data, gammeId, candidate)).global,
  candidate => money(partPrice * candidate),
  costIsNonDecreasing(data),
 );
 return { ...result, economic_quantity };
}

export async function readGammeProfitabilityTx(tx: Pick<PoolClient, 'query'>, gammeId: string, quantity: number,
 options?: { economicFrom?: number },
) {
 return estimateGammeProfitability(await readGammeProfitabilityDataTx(tx, gammeId), gammeId, quantity, options);
}

const frozenRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const frozenText = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
function frozenAmount(value: unknown): number | null {
  const amount = typeof value === 'number' || frozenText(value) !== null ? numeric(value) : null;
  return amount !== null && amount >= 0 ? amount : null;
}

/** The OF keeps its manufacturing inputs even when the current technical routing is edited. */
export async function readFrozenOfProfitabilityTx(tx: Pick<PoolClient, 'query'>, ofId: number, quantity: number,
  options?: { economicFrom?: number },
) {
  const row = (await tx.query<{ piece_id: string; version_id: string; prix_unitaire: string | null; ensemble: boolean; snapshot: unknown }>(
    `SELECT p.id::text AS piece_id,o.piece_technique_version_id::text AS version_id,
        p.prix_unitaire,p.ensemble,o.technical_snapshot AS snapshot
       FROM public.ordres_fabrication o JOIN public.pieces_techniques p ON p.id=o.piece_technique_id
      WHERE o.id=$1::bigint AND o.technical_snapshot_sha256 IS NOT NULL`, [ofId],
  )).rows[0];
  if (!row || Object.keys(frozenRecord(row.snapshot)).length === 0) return null;
  const snapshot = frozenRecord(row.snapshot);
  const preparedPurchases = frozenRecord(snapshot.preparation_evidence).purchases;
  const hasPreparedPurchases = Array.isArray(preparedPurchases);
  const purchaseRows = hasPreparedPurchases ? preparedPurchases : snapshot.achats;
  const missingEvidence: string[] = [];
  if (!Array.isArray(purchaseRows)) missingEvidence.push('Achats absents du dossier figé');

  const operations: OperationCost[] = (Array.isArray(snapshot.operations) ? snapshot.operations : []).map((value, index) => {
    const op = frozenRecord(value);
    const id = frozenText(op.id) ?? `operation-${index + 1}`;
    const phase = frozenAmount(op.phase), type_operation = frozenText(op.type_operation) ?? '';
    const tp = frozenAmount(op.tp), tf_unit = frozenAmount(op.tf_unit), qte = frozenAmount(op.qte), coef = frozenAmount(op.coef);
    if (!type_operation || [tp, tf_unit, qte, coef].some(amount => amount === null))
      missingEvidence.push(`Temps ou coefficient absent du dossier figé · OP ${phase ?? id}`);
    return {
      id, phase, type_operation, tp, tf_unit, qte, coef, taux_horaire: frozenAmount(op.taux_horaire),
      taux_horaire_source: frozenText(op.taux_horaire_source), prix_vente_horaire: frozenAmount(op.prix_vente_horaire),
      devise: frozenText(op.devise) ?? '',
    };
  });
  const purchases: PurchaseCost[] = (Array.isArray(purchaseRows) ? purchaseRows : []).map((value, index) => {
    const purchase = frozenRecord(value);
    const id = frozenText(purchase.id) ?? `achat-${index + 1}`;
    const designation = frozenText(purchase.designation) ?? frozenText(purchase.nom);
    const label = designation ?? id;
    const type_achat = frozenText(purchase.type_achat) ?? '';
    const unite_prix = frozenText(purchase.unite_prix);
    const quantite = frozenAmount(purchase.quantite);
    const quantite_pieces = frozenAmount(purchase.quantite_pieces);
    const longueur_mm = frozenAmount(purchase.longueur_mm);
    const forfait_ht = frozenAmount(purchase.forfait_ht);
    const minimum_facturation_ht = frozenAmount(purchase.minimum_facturation_ht);
    if (!type_achat || !unite_prix || quantite === null)
      missingEvidence.push(`Quantité ou unité absente du dossier figé · ${label}`);
    if (type_achat === 'MATIERE' && ['MM', 'M'].includes(unite_prix?.toUpperCase() ?? '')
      && (!(quantite_pieces && quantite_pieces > 0) || !(longueur_mm && longueur_mm > 0)))
      missingEvidence.push(`Longueur ou rendement de coupe absent du dossier figé · ${label}`);
    if (!hasPreparedPurchases && type_achat === 'TRAITEMENT'
      && !['forfait_ht', 'minimum_facturation_ht'].every(field => Object.prototype.hasOwnProperty.call(purchase, field)))
      missingEvidence.push(`Minimum ou forfait du traitement absent du dossier historique · ${label}`);
    const unit_price = minimum_facturation_ht !== null
      ? frozenAmount(purchase.prix) ?? frozenAmount(purchase.pu_achat)
      : frozenAmount(purchase.pu_achat) ?? frozenAmount(purchase.prix);
    return { id, designation, type_achat, quantite, unite_prix, longueur_mm, quantite_pieces, unit_price, forfait_ht, minimum_facturation_ht };
  });
  const manufacturingMode = frozenText(frozenRecord(snapshot.version).manufacturing_mode);
  const ensemble = manufacturingMode === 'ASSEMBLY' || (Array.isArray(snapshot.nomenclature) && snapshot.nomenclature.length > 0)
    || (manufacturingMode === null && row.ensemble);
  const context = { piece_id: row.piece_id, version_id: row.version_id, prix_unitaire: row.prix_unitaire, ensemble };
  return estimateGammeProfitability({ context, operations, purchases, missingEvidence }, frozenText(frozenRecord(snapshot.gamme).id), quantity, options);
}

export async function repoGammeProfitability(gammeId: string, quantity: number, options?: { economicFrom?: number }) {
 const tx = await db.connect();
 try {
  await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const data = await readGammeProfitabilityDataTx(tx, gammeId);
  await tx.query('COMMIT');
  return estimateGammeProfitability(data, gammeId, quantity, options);
 } catch (error) {
  await tx.query('ROLLBACK');
  throw error;
 } finally {
  tx.release();
 }
}
