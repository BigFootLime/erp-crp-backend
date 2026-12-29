import { frozenPurchasesSql } from '../production/repository/frozen-purchases.sql';
import { compatibleSubcontractVersionsSql } from "./subcontract-version.sql";
import { treatmentRequirements } from "../commande-fournisseur/domain/treatment-purchase-requirements";
import {effectivePreparationVersionSql} from '../production/repository/effective-preparation-version.sql';
import {preparationAudit} from '../production/repository/production-preparation.repository';
import type { PoolClient } from 'pg';
import pool from '../../config/database';
import { HttpError } from '../../utils/httpError';
import { coverageFingerprint } from '../production/domain/of-material';
import { assertMaterialOriginLimit } from '../production/domain/of-material-policy';
import { readMaterialOriginPolicyTx } from '../production/repository/of-material-policy.repository';
import { consumableCommand } from '../production/repository/consumable-command.repository';
import type { AuditContext } from '../production/repository/production.repository';
import { createMaterialDraftsTx, recomputeTotauxTx } from '../commande-fournisseur/repository/commande-fournisseur.repository';
import { readSubcontractPredecessorsTx } from '../commande-fournisseur/repository/subcontract-purchase.repository';
import { subcontractSelection, type SubcontractProcurementCommand, type SubcontractDemandCommand, type SubcontractSelection } from './subcontract-procurement.validators';
import { readSubcontractPlanTx } from "./subcontract-plan.repository";
import type { MaterialProvider } from "./subcontract-purchase-evidence.repository";
import { assertSubcontractPieceUnit, assertSubcontractSupplement } from './subcontract-procurement.domain';
import { servicePurchasePreparations, type ServicePreparation } from './subcontract-preparation.domain';
import { readPurchasePreparationsTx, savePurchasePreparationsTx } from '../production/repository/purchase-preparation.repository';
type Db = Pick<PoolClient, 'query'>;
type Purchase = {
    id: string;
    article_id: string | null;
    fournisseur_id?: string | null;
    type_achat: string;
    designation?: string;
    nom?: string;
    gamme_operation_id?: string | null;
    prix?: number | string | null;
    pu_achat?: number | string | null;
    forfait_ht?: number | string | null;
    minimum_facturation_ht?: number | string | null;
    materialProvider?: MaterialProvider;
    planVersionId?: string | null;
};
export async function readSubcontractMaterialPolicy(
    tx: Db, purchase: Purchase, pieceVersionId: string | null, catalogueId?: string | null, operationId?: string | null,
) {
    const plan = purchase.materialProvider && purchase.planVersionId && pieceVersionId ? await readSubcontractPlanTx(tx, {
        pieceVersionId, versionId: purchase.planVersionId,
    }) : null;
    const source = purchase.article_id && (purchase.type_achat === "TRAITEMENT" || catalogueId)
      ? (await tx.query<{spec: Parameters<typeof treatmentRequirements>[0]; requirement: string | null; treatment: boolean}>(`
          SELECT t.spec_canonical AS spec, c.exigence_qualite AS requirement, t.article_id IS NOT NULL AS treatment
          FROM public.articles a
          LEFT JOIN public.articles_traitement t ON t.article_id=a.id
          LEFT JOIN public.fournisseur_catalogue c ON c.id=$2::uuid AND c.article_id=a.id AND c.actif
          WHERE a.id=$1::uuid`, [purchase.article_id, catalogueId ?? null])).rows[0] : undefined;
    // Only the instruction of the OF operation is public. Do not copy free-form shop notes.
    const instruction = source?.treatment && operationId ? (await tx.query<{value: string | null}>(`
        SELECT CASE WHEN (setting.settings->'values') ? 'consignes' THEN setting.settings#>>'{values,consignes}'
          WHEN frozen.item IS NOT NULL THEN frozen.item->>'consignes' ELSE pt.consignes END AS value
        FROM public.of_operations op JOIN public.ordres_fabrication ord ON ord.id=op.of_id
        LEFT JOIN public.workshop_operation_settings setting ON setting.of_operation_id=op.id
        LEFT JOIN public.pieces_techniques_operations pt ON pt.id=op.source_piece_operation_id
        LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(COALESCE(ord.technical_snapshot->'operations','[]'::jsonb)) item
          WHERE item->>'phase'=op.phase::text LIMIT 1) frozen ON true
        WHERE op.id=$1::uuid`, [operationId])).rows[0]?.value : null;
    const requirements = source?.treatment ? treatmentRequirements(source.spec, source.requirement, instruction) : [];
    const documents = purchase.materialProvider === "SUPPLIER"
        ? ["BON_LIVRAISON", "CERTIFICAT_CONFORMITE", "CERTIFICAT_MATIERE"]
        : purchase.materialProvider ? ["BON_LIVRAISON", "CERTIFICAT_CONFORMITE"] : [];
    if (source?.treatment) {
        if (!documents.includes("BON_LIVRAISON")) documents.push("BON_LIVRAISON");
        documents.push("CERTIFICAT_TRAITEMENT");
    }
    const snapshot = {
        ...(purchase.materialProvider && { materialProvider: purchase.materialProvider }),
        ...(source?.treatment && { treatment: { requirements, documents } }),
    };
    if (!plan) return { snapshot, documents, requirements };
    const { storageKey: _storageKey, ...frozenPlan } = plan;
    return { snapshot: { ...snapshot, plan: frozenPlan }, documents, requirements };
}

export async function readSubcontractProcurementTx(tx: Db, ofId: number, selectionOverride?: SubcontractSelection) {
    const of = (await tx.query<{
        id: number;
        number: string;
        quantity: number;
        status: string;
        hash: string | null;
        technicalVersion: string | null;
        ofRevisionId: string | null;
        purchases: Purchase[];
    }>(`
    SELECT o.id::int,o.numero AS number,o.quantite_lancee::float8 AS quantity,o.statut::text AS status,o.technical_snapshot_sha256 AS hash,
      ${effectivePreparationVersionSql("o")}::text AS "technicalVersion",r.id::text AS "ofRevisionId",
      COALESCE(${frozenPurchasesSql("o")},
        (SELECT jsonb_agg(to_jsonb(p)) FROM public.pieces_techniques_achats p WHERE p.piece_technique_id=o.piece_technique_id AND p.piece_technique_version_id=${effectivePreparationVersionSql("o")}),'[]'::jsonb) AS purchases
    FROM public.ordres_fabrication o LEFT JOIN public.of_revisions r ON r.of_id=o.id AND r.statut='ACTIVE' WHERE o.id=$1`, [ofId])).rows[0];
    if (!of)
        throw new HttpError(404, 'OF_NOT_FOUND', 'OF introuvable.');
    const servicePurchases = of.purchases.filter(p => ['SOUS_TRAITANCE', 'TRAITEMENT'].includes(p.type_achat));
    const { rows: policies } = await tx.query<{
        articleId: string; materialProvider: MaterialProvider; planVersionId: string | null;
    }>(`SELECT d.article_id::text AS "articleId",d.material_provider AS "materialProvider",
        d.plan_document_version_id::text AS "planVersionId"
      FROM public.article_subcontract_definition d JOIN public.articles a ON a.id=d.article_id
      WHERE d.article_id=ANY($1::uuid[]) AND d.piece_technique_version_id IN (${compatibleSubcontractVersionsSql("$2")})
        AND (d.plan_document_version_id IS NOT NULL OR a.code LIKE 'ST-%')`,
      [servicePurchases.flatMap(purchase => purchase.article_id ? [purchase.article_id] : []),of.technicalVersion]);
    const purchases = servicePurchases.map(purchase => {
        const policy = policies.find(policy => policy.articleId === purchase.article_id);
        return policy ? { ...purchase, materialProvider: policy.materialProvider, planVersionId: policy.planVersionId } : purchase;
    });
    const operations = (await tx.query<{
        id: string;
        sourceId: string | null;
        label: string;
        status: string;
        phase: number;
        returnDue: string | null;
    }>(`
    SELECT op.id::text,op.source_piece_operation_id::text AS "sourceId",op.designation AS label,op.status::text,op.phase,
      (SELECT (max(e.end_ts) AT TIME ZONE 'Europe/Paris')::date::text FROM public.planning_events e
       WHERE e.of_operation_id=op.id AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS "returnDue"
    FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
    LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id
    LEFT JOIN LATERAL(SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) WHERE value->>'phase'=op.phase::text LIMIT 1) frozen ON true
    WHERE op.of_id=$1 AND op.status::text<>'CANCELLED' AND COALESCE(frozen.value->>'type_operation',source.type_operation)='SOUS_TRAITANCE'
      AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')) ORDER BY op.phase,op.id`, [ofId])).rows;
    const policy = await readMaterialOriginPolicyTx(tx, [ofId]);
    assertMaterialOriginLimit(policy, []);
    const origins = (await tx.query<{
        id: string;
        label: string;
    }>('SELECT id::text,lot_code AS label FROM public.lots WHERE id=ANY($1::uuid[]) ORDER BY lot_code,id', [policy.usedOrigins])).rows;
    const offers = (await tx.query<{
        id: string;
        articleId: string;
        supplierId: string;
        supplierName: string;
        preferred: boolean;
        unit: string;
        price: number | null;
        currency: string;
        delay: number | null;
        leadBasis: "CALENDAR"|"WORKING";
        delaySource: "ARTICLE"|"CATALOGUE"|null;
        reference: string | null;
        forfait: number | null;
        minimumInvoice: number | null;
        minimumQuantity: number | null;
    qualityRequirement: string | null;
    }>(`
    SELECT c.id::text,c.article_id::text AS "articleId",c.fournisseur_id::text AS "supplierId",COALESCE(f.nom,f.raison_sociale) AS "supplierName",
      (profile.preferred_catalogue_id IS NOT DISTINCT FROM c.id) AS preferred,
      c.unite AS unit,c.prix_unitaire::float8 AS price,c.devise AS currency,COALESCE(c.delai_jours,sd.lead_time_days) AS delay,
      CASE WHEN c.delai_jours IS NULL AND sd.lead_time_basis='CALENDAR' THEN 'CALENDAR' ELSE 'WORKING' END AS "leadBasis",
      CASE WHEN c.delai_jours IS NOT NULL THEN 'CATALOGUE' WHEN sd.lead_time_days IS NOT NULL THEN 'ARTICLE' END AS "delaySource",
      c.reference_fournisseur AS reference,
      c.forfait_ht::float8 AS forfait,c.minimum_facturation_ht::float8 AS "minimumInvoice",c.moq::float8 AS "minimumQuantity",c.exigence_qualite AS "qualityRequirement"
    FROM public.fournisseur_catalogue c JOIN public.fournisseurs f ON f.id=c.fournisseur_id
    LEFT JOIN public.article_procurement_profile profile ON profile.article_id=c.article_id
    LEFT JOIN public.article_subcontract_definition sd ON sd.article_id=c.article_id
    WHERE c.article_id=ANY($1::uuid[]) AND c.actif AND f.actif IS NOT FALSE AND COALESCE(f.status,'') NOT IN ('archive','inactif')
      AND(c.valid_from IS NULL OR c.valid_from<=current_date) AND(c.valid_to IS NULL OR c.valid_to>=current_date) ORDER BY 4,c.id`, [purchases.flatMap(p => p.article_id ? [p.article_id] : [])])).rows;
    const drafts = (await tx.query<{
        forecastOnly:boolean;
        lineId: string;
        purchaseId: string | null;
        operationId: string;
        originId: string | null;
        quantity: number;
        orderId: string;
        code: string;
        status: string;
    }>(`
    SELECT COALESCE((p.preparation_snapshot->>'planningForecast')::boolean,false) AND c.statut='BROUILLON' AS "forecastOnly",p.line_id::text AS "lineId",p.preparation_snapshot->'purchase'->>'id' AS "purchaseId",
      p.operation_id::text AS "operationId",p.material_origin_id::text AS "originId",GREATEST(0,COALESCE(fee.qty_planned,l.quantite)-COALESCE(l.qty_annulee,0))::float8 AS quantity,
      c.id::text AS "orderId",c.code,c.statut::text AS status FROM public.subcontract_purchase_origins p
    JOIN public.commande_fournisseur_ligne l ON l.id=p.line_id JOIN public.commande_fournisseur c ON c.id=l.commande_id
    LEFT JOIN public.subcontract_work_packages fee ON fee.supplier_order_line_id=l.id AND fee.billing_mode='FLAT_FEE'
    WHERE p.of_id=$1 AND l.statut_ligne='ACTIVE' AND c.statut<>'ANNULEE' ORDER BY p.created_at,p.line_id`, [ofId])).rows;
    const destinations = (await tx.query<{
        id: string;
        name: string;
    }>('SELECT id::text,COALESCE(code,code_magasin) AS name FROM public.magasins ORDER BY 2')).rows;
    const predecessorState = await Promise.all(operations.map(async (op) => ({ operationId: op.id, predecessors: await readSubcontractPredecessorsTx(tx, op.id) })));
    const coveredByOfId = (await tx.query<{ id: number }>(`SELECT c.producer_of_id::bigint::int AS id
      FROM public.production_consolidation_allocations a JOIN public.production_consolidations c ON c.id=a.consolidation_id
      WHERE a.source_of_id=$1 AND a.state='ACTIVE' AND c.state='ACTIVE'`, [ofId])).rows[0]?.id ?? null;
    const savedRows = (await tx.query<{ selection: unknown }>(`SELECT snapshot->'service'->'selection' AS selection
      FROM public.production_purchase_preparations WHERE of_id=$1 AND kind='PRESTATION' AND status<>'PERIMEE'
      AND technical_version_id IS NOT DISTINCT FROM $2::uuid AND technical_hash IS NOT DISTINCT FROM $3::text
      AND of_revision_id IS NOT DISTINCT FROM $4::uuid ORDER BY updated_at DESC,id`, [ofId, of.technicalVersion, of.hash, of.ofRevisionId])).rows;
    const selections = savedRows.flatMap(row => { const parsed = subcontractSelection.safeParse(row.selection); return parsed.success ? [parsed.data] : []; });
    if (selectionOverride) {
        const purchase = purchases.find(p => p.id === selectionOverride.purchaseId);
        if (!purchase || selectionOverride.operationId && !operations.some(op => op.id === selectionOverride.operationId && (!purchase.gamme_operation_id || purchase.gamme_operation_id === op.sourceId))
            || selectionOverride.catalogueId && !offers.some(offer => offer.id === selectionOverride.catalogueId && offer.articleId === purchase.article_id))
            throw new HttpError(422, 'SUBCONTRACT_SELECTION_INVALID', 'Choisissez la prestation, sa phase et des conditions fournisseur actuellement applicables.');
        if (selectionOverride.destinationId && !destinations.some(destination => destination.id === selectionOverride.destinationId))
            throw new HttpError(422, 'SUBCONTRACT_DESTINATION_INVALID', 'Choisissez un magasin existant.');
        selections.unshift(selectionOverride);
    }
    const result = { of: { ...of, purchases: undefined }, coveredByOfId, maximumOrigins: policy.maximumLots,
        hasDirectMaterial: of.purchases.some(p => p.type_achat === 'MATIERE'), purchases, operations, origins, offers, drafts, destinations, predecessorState };
    const proposals = servicePurchasePreparations(result, selections);
    const prepared = await readPurchasePreparationsTx(tx, proposals, ofId, 'PRESTATION');
    // Ledger timestamps are excluded: saving the same projection must not invalidate itself.
    return { ...result, version: coverageFingerprint({ ...result, proposals }),
        purchasePreparations: prepared.items as Array<ServicePreparation & { id: string | null; saved: boolean; updatedAt: string | null }>, purchasePreparationsRequireSync: prepared.requiresSync };
}
export async function readSubcontractProcurement(ofId: number) {
    const tx = await pool.connect();
    try {
        await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const result = await readSubcontractProcurementTx(tx, ofId);
        await tx.query('COMMIT');
        return result;
    }
    catch (error) {
        await tx.query('ROLLBACK');
        throw error;
    }
    finally {
        tx.release();
    }
}
function assertServiceProducer(current: { coveredByOfId: number | null }) {
    if (current.coveredByOfId) throw new HttpError(409, 'OF_COVERED_BY_CONSOLIDATION',
        'Les prestations de cet OF sont préparées dans son OF de regroupement.', { producerOfId: current.coveredByOfId });
}
export async function prepareSubcontractDemands(ofId: number, body: SubcontractDemandCommand, audit: AuditContext) {
    return consumableCommand({ ofId }, 'SUBCONTRACT_PREPARE_PURCHASES', body, audit, async tx => {
        const current = await readSubcontractProcurementTx(tx, ofId);
        assertServiceProducer(current);
        if (body.expectedVersion !== current.version) throw new HttpError(409, 'SUBCONTRACT_PROCUREMENT_CHANGED',
            'Les prestations, lots ou conditions fournisseur ont changé. Relisez la préparation.');
        const selected = body.selection ? await readSubcontractProcurementTx(tx, ofId, body.selection) : current;
        await savePurchasePreparationsTx(tx, selected.purchasePreparations, 'PRESTATION', ofId, selected.version, audit, { persistCovered: !!body.selection });
        return { prepared: selected.purchasePreparations.length };
    });
}
export async function prepareSubcontractProcurement(ofId: number, body: SubcontractProcurementCommand, audit: AuditContext) {
    return consumableCommand({ ofId }, 'SUBCONTRACT_PREPARE', body, audit, async (tx) => {
        const current = await readSubcontractProcurementTx(tx, ofId);
        assertServiceProducer(current);
        if (body.expectedVersion !== current.version)
            throw new HttpError(409, 'SUBCONTRACT_PROCUREMENT_CHANGED', 'Les origines, achats ou opérations ont changé. Relisez la préparation.');
        if (!current.of.hash)
            throw new HttpError(409, 'SUBCONTRACT_SNAPSHOT_REQUIRED', 'Validez le dossier technique de cet OF avant de préparer la sous-traitance.');
        const purchase = current.purchases.find(p => p.id === body.purchaseId), operation = current.operations.find(op => op.id === body.operationId), offer = current.offers.find(o => o.id === body.catalogueId);
        if (!purchase?.article_id || !operation || !offer || offer.articleId !== purchase.article_id || purchase.gamme_operation_id && purchase.gamme_operation_id !== operation.sourceId)
            throw new HttpError(422, 'SUBCONTRACT_PURCHASE_INVALID', 'Choisissez l’achat, sa phase de sous-traitance et les conditions fournisseur correspondantes.');
        if (body.destinationId && !current.destinations.some(d => d.id === body.destinationId))
            throw new HttpError(422, 'SUBCONTRACT_DESTINATION_INVALID', 'Choisissez un magasin existant.');
        assertSubcontractPieceUnit(offer.unit);
        const supplierMaterial = purchase.materialProvider === "SUPPLIER";
        const serviceOrigins = supplierMaterial ? [] : current.origins;
        if (!supplierMaterial && current.hasDirectMaterial && !serviceOrigins.length)
            throw new HttpError(409, 'SUBCONTRACT_MATERIAL_REQUIRED', 'Réservez les lots matière avant de préparer leurs lignes de sous-traitance.');
        const roots = body.rows.map(r => r.originId);
        if (new Set(roots).size !== roots.length || (serviceOrigins.length ? roots.some(id => !id || !serviceOrigins.some(o => o.id === id)) : roots.length !== 1 || roots[0] !== null))
            throw new HttpError(422, 'SUBCONTRACT_ORIGIN_INVALID', supplierMaterial
              ? 'La matière est fournie par le sous-traitant. Préparez une seule ligne sans lot CRP.'
              : 'Choisissez une seule ligne pour chaque origine matière engagée dans cet OF.');
        const policy = await readSubcontractMaterialPolicy(tx, purchase, current.of.technicalVersion, offer.id, operation.id);
        const predecessors = current.predecessorState.find(state => state.operationId === operation.id)?.predecessors ?? [];
        assertSubcontractSupplement({ purchaseId: purchase.id, operationId: operation.id, ofQuantity: current.of.quantity,
            lines: current.drafts.filter(d=>!d.forecastOnly), rows: body.rows, predecessors });
        if (!body.due && offer.delay === null)
            throw new HttpError(422, 'SUBCONTRACT_DELAY_REQUIRED', 'Confirmez une date de retour ou un délai fournisseur avant de préparer les lignes.');
        const provisional=current.drafts.filter(d=>d.forecastOnly&&d.operationId===operation.id&&d.purchaseId===purchase.id);
        if(provisional.length){
          const ids=provisional.map(d=>d.lineId);
          const locked=(await tx.query<{id:string}>(`SELECT l.id::text FROM public.commande_fournisseur_ligne l JOIN public.commande_fournisseur c ON c.id=l.commande_id WHERE l.id=ANY($1::uuid[]) AND l.statut_ligne='ACTIVE' AND c.statut='BROUILLON' FOR UPDATE OF c,l`,[ids])).rows;
          if(locked.length!==ids.length)throw new HttpError(409,'SUBCONTRACT_PROCUREMENT_CHANGED','Un brouillon prévisionnel a changé. Relisez ses lignes.');
          await tx.query(`UPDATE public.commande_fournisseur_ligne SET statut_ligne='ANNULEE',updated_at=now(),updated_by=$2 WHERE id=ANY($1::uuid[])`,[ids,audit.user_id]);
          for(const orderId of new Set(provisional.map(d=>d.orderId)))await recomputeTotauxTx(tx,orderId);
          await preparationAudit(tx,audit,ofId,'production.subcontract.forecast.replaced',{line_ids:ids,reason:body.reason});
        }
        const commands = await createMaterialDraftsTx(tx, body.rows.map(row => ({ type: 'SOUS_TRAITANCE' as const, needId: null, ofId, sourceRef: purchase.id, articleId: purchase.article_id!, designation: `${purchase.designation ?? purchase.nom ?? operation.label} · ${row.originId ? serviceOrigins.find(o => o.id === row.originId)!.label : supplierMaterial ? 'Matière fournie par le sous-traitant' : 'Sans MP directe'}`,
            supplierId: offer.supplierId, currency: offer.currency, destinationId: body.destinationId, unit: offer.unit, quantity: row.quantity, assigned: 0, price: offer.price, due: body.due, delay: offer.delay, catalogueId: offer.id, supplierReference: offer.reference, requirements: policy.requirements, documentRequirements: policy.documents, operation: operation.label,
            subcontract: { operationId: operation.id, materialOriginId: row.originId, snapshot: { purchase, operation, ...policy.snapshot, leadBasis:offer.leadBasis, delaySource:offer.delaySource, unit: offer.unit, origin: row.originId, quantity: row.quantity, reason: body.reason, technicalHash: current.of.hash, predecessors: current.predecessorState.find(s => s.operationId === operation.id) } } })), audit);
        const procurement = await readSubcontractProcurementTx(tx, ofId, { purchaseId: body.purchaseId, operationId: body.operationId,
            catalogueId: body.catalogueId, destinationId: body.destinationId, due: body.due });
        await savePurchasePreparationsTx(tx, procurement.purchasePreparations, 'PRESTATION', ofId, procurement.version, audit);
        return { commands };
    });
}
