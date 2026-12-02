import type { PoolClient } from 'pg';
import pool from '../../../config/database';
import { HttpError } from '../../../utils/httpError';
import { withRealtimeOutboxTransaction } from '../../../shared/realtime/realtime-outbox-transaction';
import { readOfDeliveryAffairs, readOfDocumentCommercial } from './of-document-commercial.repository';
import { preparationAudit } from './production-preparation.repository';
import type { AuditContext } from './production.repository';
import { createRecursiveOrdresFabrication } from '../domain/of-generation';
import { materialPropertiesFingerprint } from '../domain/of-material';
import { assertDefinitiveLoss } from '../domain/definitive-loss';
import type { ProductionLossCommand } from '../validators/production-loss.validators';
type Db = Pick<PoolClient, 'query'>;
export async function readLossesTx(tx: Db, ofId: number) {
    const of = (await tx.query<{
        id: number;
        numero: string;
        status: string;
        launched: number;
        produced: number;
        piece_technique_id: string;
        piece_technique_version_id: string | null;
        article_id: string | null;
        client_id: string | null;
        affaire_id: number | null;
        commande_id: number | null;
        commande_ligne_id: number | null;
    }>(`SELECT id::int,numero,statut::text AS status,quantite_lancee::float8 AS launched,quantite_bonne::float8 AS produced,piece_technique_id::text,piece_technique_version_id::text,article_id::text,client_id,affaire_id::int,commande_id::int,commande_ligne_id::int
     FROM public.ordres_fabrication WHERE id=$1`, [ofId])).rows[0];
    if (!of)
        throw new HttpError(404, 'OF_NOT_FOUND', 'OF introuvable.');
    const operations = (await tx.query<{
        id: string;
        label: string;
        status: string;
        phase: number;
        loss: number;
        covered: number;
        potential: boolean;
    }>(`
    SELECT o.id::text,o.designation AS label,o.status::text,o.phase,COALESCE((SELECT sum(qty_scrap) FROM public.production_quantity_declarations WHERE operation_id=o.id),0)::float8 AS loss,
      COALESCE((SELECT sum(c.quantity) FROM public.production_loss_complements c JOIN public.ordres_fabrication f ON f.id=c.complement_of_id
        WHERE c.source_operation_id=o.id AND f.statut::text<>'ANNULE'),0)::float8 AS covered,
      EXISTS(SELECT 1 FROM public.production_material_debits d WHERE d.operation_id=o.id AND d.quantity_kind='POTENTIAL' AND d.compensates_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM public.production_material_debits correction WHERE correction.compensates_id=d.id)) AS potential
    FROM public.of_operations o WHERE o.of_id=$1 AND (o.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=o.revision_id AND r.statut='ACTIVE')) ORDER BY o.phase,o.id`, [ofId])).rows;
    const complements = (await tx.query(`SELECT c.id::text,c.source_operation_id::text AS "operationId",c.complement_of_id::int AS "ofId",f.numero,
    c.quantity::float8,c.reason,c.created_at AS "createdAt",f.statut::text AS status,u.username AS actor,
      CASE WHEN f.statut='BROUILLON' AND f.commande_ligne_id=source.commande_ligne_id AND f.article_id=source.article_id
        AND f.piece_technique_id=source.piece_technique_id
        AND COALESCE(f.piece_technique_version_id::text,f.technical_preparation->>'selected_version_id')=source.piece_technique_version_id::text
      THEN least(c.quantity,f.quantite_lancee)::float8 ELSE 0 END AS "pendingDraftQty"
    FROM public.production_loss_complements c JOIN public.ordres_fabrication f ON f.id=c.complement_of_id JOIN public.users u ON u.id=c.created_by
    JOIN public.ordres_fabrication source ON source.id=c.source_of_id
    WHERE c.source_of_id=$1 ORDER BY c.created_at,c.id`, [ofId])).rows;
    const terminal = operations.at(-1);
    let commercialShortfall: { operationId: string; quantity: number; affaires: string[] } | null = null;
    if (of.commande_ligne_id && of.status === 'TERMINE' && of.produced < of.launched
      && terminal && operations.every(operation => operation.status === 'DONE')) {
        const cadences = await readOfDeliveryAffairs(tx, ofId);
        const commercial = await readOfDocumentCommercial(tx, ofId);
        const linkedAffairs = new Map(cadences.map(affair => [affair.affaire_id, affair.reference]));
        if (commercial.scope === 'CUSTOMER' && commercial.sourceOrders.length === 1 && commercial.sourceOrders[0].id === ofId && linkedAffairs.size > 0
          && commercial.affairs.every(affair => linkedAffairs.has(affair.affaireId))) {
            const coverage = commercial.quantity;
            const counted = new Set(commercial.otherOrderIds);
            // A proposed draft keeps its pinned revision in technical_preparation until validation.
            const pendingDrafts = complements.filter(complement => complement.status === 'BROUILLON' && !counted.has(complement.ofId))
                .reduce((sum, complement) => sum + complement.pendingDraftQty, 0);
            const deficit = Math.ceil(coverage.quantiteDemandee - coverage.quantiteLivree - coverage.stockReserve
                - coverage.couvertAutresOf - coverage.quantiteAffecteeCetOf - pendingDrafts);
            const quantity = Math.min(deficit, Math.max(0, Math.floor(of.launched - of.produced)));
            if (quantity > 0) commercialShortfall = { operationId: terminal.id, quantity, affaires: [...linkedAffairs.values()] };
        }
    }
    const candidateOrders = commercialShortfall ? (await tx.query<{ id: number; number: string; remaining: number }>(`
        SELECT candidate.id::int,candidate.numero AS number,remaining.quantity::float8 AS remaining
        FROM public.ordres_fabrication candidate
        CROSS JOIN LATERAL (
          SELECT candidate.quantite_lancee - candidate.quantite_rebut - COALESCE(sum(lot.qty_ok),0) AS quantity
          FROM public.of_output_lots lot WHERE lot.of_id=candidate.id
        ) remaining
        LEFT JOIN public.commande_client command ON command.id=candidate.commande_id
        WHERE candidate.id<>$1 AND candidate.article_id=$2::uuid AND candidate.piece_technique_version_id=$3::uuid
          AND candidate.parent_of_id IS NULL AND candidate.commande_ligne_id IS NULL
          AND candidate.statut IN ('EN_COURS','EN_PAUSE') AND remaining.quantity >= $4
          AND (candidate.commande_id IS NULL OR (command.order_type='INTERNE' AND command.internal_order_purpose='STOCK'))
          AND NOT EXISTS (SELECT 1 FROM public.production_consolidations g WHERE g.producer_of_id=candidate.id AND g.state='ACTIVE')
          AND NOT EXISTS (SELECT 1 FROM public.production_consolidation_allocations a
            JOIN public.production_consolidations g ON g.id=a.consolidation_id AND g.state='ACTIVE'
            WHERE a.source_of_id=candidate.id AND a.state='ACTIVE')
          AND NOT EXISTS (SELECT 1 FROM public.production_loss_complements c WHERE c.complement_of_id=candidate.id)
          AND NOT EXISTS (SELECT 1 FROM public.delivery_urgency_recoveries recovery WHERE recovery.recovery_of_id=candidate.id)
        ORDER BY candidate.date_fin_prevue NULLS LAST,candidate.id LIMIT 10`,
        [ofId, of.article_id, of.piece_technique_version_id, commercialShortfall.quantity])).rows : [];
    return { of, commercialShortfall, candidateOrders, operations: operations.map(op => ({ ...op, remaining: Math.max(0, op.loss - op.covered) })), complements,
        version: materialPropertiesFingerprint({ of, operations, complements, commercialShortfall }) };
}
export async function readProductionLosses(ofId: number) {
    const tx = await pool.connect();
    try {
        await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const result = await readLossesTx(tx, ofId);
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
export async function createLossComplement(ofId: number, body: ProductionLossCommand, audit: AuditContext) {
    return withRealtimeOutboxTransaction(await pool.connect(), tx => createLossComplementTx(tx, ofId, body, audit));
}

export async function createLossComplementTx(tx: PoolClient, ofId: number, body: ProductionLossCommand, audit: AuditContext) {
    await tx.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`production-loss:${body.idempotencyKey}`]);
    const request = { ofId, operationId: body.operationId, quantity: body.quantity, reason: body.reason, actor: audit.user_id,
        ...(body.basis ? { basis: body.basis } : {}) };
    const previous = (await tx.query<{
        complement_of_id: number;
        request_payload: unknown;
    }>('SELECT complement_of_id::int,request_payload FROM public.production_loss_complements WHERE request_key=$1::uuid', [body.idempotencyKey])).rows[0];
    if (previous) {
        if (materialPropertiesFingerprint(previous.request_payload) !== materialPropertiesFingerprint(request))
            throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Cette clé correspond à un autre complément.');
        return { ofId: previous.complement_of_id, replayed: true };
    }
    await tx.query('SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE', [ofId]);
    await tx.query('SELECT id FROM public.of_operations WHERE id=$1::uuid AND of_id=$2 FOR UPDATE', [body.operationId, ofId]);
    if (body.basis === 'AFFAIRES') {
        const link = (await tx.query<{ line_id: number | null }>(
            'SELECT commande_ligne_id::int AS line_id FROM public.ordres_fabrication WHERE id=$1', [ofId])).rows[0];
        if (link?.line_id) {
            await tx.query('SELECT id FROM public.commande_ligne WHERE id=$1 FOR UPDATE', [link.line_id]);
            await tx.query('SELECT id FROM public.commande_ligne_affaire_allocation WHERE commande_ligne_id=$1 ORDER BY id FOR UPDATE', [link.line_id]);
        }
    }
    const current = await readLossesTx(tx, ofId);
    if (current.version !== body.expectedVersion)
        throw new HttpError(409, 'PRODUCTION_LOSS_CHANGED', 'Les pertes ou leurs compléments ont changé. Relisez le bilan.');
    const operation = current.operations.find(op => op.id === body.operationId);
    if (!operation)
        throw new HttpError(404, 'OF_OPERATION_NOT_FOUND', 'Opération introuvable dans cet OF.');
    if (body.basis === 'AFFAIRES') {
        if (operation.id !== current.commercialShortfall?.operationId || body.quantity > current.commercialShortfall.quantity)
            throw new HttpError(409, 'PRODUCTION_SHORTFALL_CHANGED', 'La quantité restant à couvrir a changé. Relisez le bilan des affaires.');
    } else {
        assertDefinitiveLoss({ ...operation, quantity: body.quantity });
    }
    const evidence = body.basis === 'AFFAIRES' ? current.commercialShortfall : operation;
    const generated = await createRecursiveOrdresFabrication(tx, { source_type: 'MANUAL', commande_id: current.of.commande_id, commande_numero: null,
        commande_ligne_id: current.of.commande_ligne_id, livraison_affaire_id: current.of.affaire_id, client_id: current.of.client_id,
        root_article_id: current.of.article_id, root_piece_technique_id: current.of.piece_technique_id, root_pinned_version_id: current.of.piece_technique_version_id,
        qty_to_produce: body.quantity, user_id: audit.user_id, force_preparation: true });
    await tx.query(`INSERT INTO public.production_loss_complements(source_of_id,source_operation_id,complement_of_id,quantity,loss_snapshot,reason,request_key,request_payload,created_by)
      VALUES($1,$2::uuid,$3,$4,$5::jsonb,$6,$7::uuid,$8::jsonb,$9)`, [ofId, body.operationId, generated.root_of_id, body.quantity, JSON.stringify(evidence), body.reason, body.idempotencyKey, JSON.stringify(request), audit.user_id]);
    await preparationAudit(tx, audit, ofId, 'production.loss.complement', { operation, evidence, basis: body.basis ?? 'REBUT', complement_of_id: generated.root_of_id, quantity: body.quantity, reason: body.reason });
    await preparationAudit(tx, audit, generated.root_of_id, 'production.of.create', { source_of_id: ofId, source_operation_id: body.operationId, quantity: body.quantity, reason: body.reason, preparation_required: true });
    return { ofId: generated.root_of_id, replayed: false };
}
