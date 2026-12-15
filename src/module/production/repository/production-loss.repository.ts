import {readSortedTreatmentBalances, syncClosedSubcontractOperationTx} from "../../subcontract/subcontract-operation-completion.repository";
import {readOperationReadinessTx} from './operation-readiness.repository';
import type { PoolClient } from 'pg';
import pool from '../../../config/database';
import { HttpError } from '../../../utils/httpError';
import { withRealtimeOutboxTransaction } from '../../../shared/realtime/realtime-outbox-transaction';
import { lockShortfallTarget, readShortfallState, replayShortfall, shortfallSchemaAvailable, writeShortfallAssignment } from './production-shortfall.repository';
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
        groupedCustomerDemand: boolean;
    }>(`SELECT id::int,numero,statut::text AS status,quantite_lancee::float8 AS launched,quantite_bonne::float8 AS produced,piece_technique_id::text,piece_technique_version_id::text,article_id::text,client_id,affaire_id::int,commande_id::int,commande_ligne_id::int,
      EXISTS(SELECT 1 FROM public.production_consolidations g
        JOIN public.production_consolidation_allocations a ON a.consolidation_id=g.id AND a.state='ACTIVE'
        JOIN public.ordres_fabrication source ON source.id=a.source_of_id
        JOIN public.commande_ligne l ON l.id=source.commande_ligne_id
        JOIN public.commande_client customer ON customer.id=l.commande_id AND customer.order_type<>'INTERNE'
        WHERE g.producer_of_id=$1 AND g.state='ACTIVE') AS "groupedCustomerDemand"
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
        material: boolean;
    }>(`
    SELECT o.id::text,o.designation AS label,o.status::text,o.phase,
      EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.operation_id=o.id AND n.of_id=o.of_id
        AND n.superseded_at IS NULL AND n.need_kind='MATIERE') AS material,COALESCE((SELECT sum(qty_scrap) FROM public.production_quantity_declarations WHERE operation_id=o.id),0)::float8 AS loss,
      COALESCE((SELECT sum(c.quantity) FROM public.production_loss_complements c JOIN public.ordres_fabrication f ON f.id=c.complement_of_id
        WHERE c.source_operation_id=o.id AND f.statut::text<>'ANNULE'),0)::float8 AS covered,
      EXISTS(SELECT 1 FROM public.production_material_debits d WHERE d.operation_id=o.id AND d.quantity_kind='POTENTIAL' AND d.compensates_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM public.production_material_debits correction WHERE correction.compensates_id=d.id)) AS potential
    FROM public.of_operations o WHERE o.of_id=$1 AND o.status::text<>'CANCELLED' AND (o.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=o.revision_id AND r.statut='ACTIVE')) ORDER BY o.phase,o.id`, [ofId])).rows;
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
    const completeStatus = ["TERMINE", "CLOTURE"].includes(of.status);
    const { balances:sortedTreatments } = await readSortedTreatmentBalances(tx, ofId, completeStatus);
    const finished = completeStatus && !!terminal && operations.every(operation => operation.status === "DONE"
      || sortedTreatments.some(balance => balance.operationId === operation.id && !balance.recorded));
    const shortfall = await readShortfallState(tx, ofId, finished);
    // A group producer has no single delivery destination. Its scrap does
    // not justify a separate unallocated OF alongside a commercial shortage.
    const byAffairOnly = of.groupedCustomerDemand || shortfall.demands.length > 0
      || shortfall.assignments.some(a=>a.status!=="ANNULE");
    const first = shortfall.demands.length === 1 ? shortfall.demands[0] : null;
    const commercialShortfall = first && terminal
        ? { operationId: terminal.id, quantity: first.quantity, affaires: [first.reference] } : null;
    const shortfalls = shortfall.demands.map(demand => ({
        allocationId: demand.allocationId, operationId: terminal!.id,
        reference: demand.reference, dueDate: demand.dueDate, quantity: demand.quantity,
        candidates: demand.candidates.map(({clientId: _client, ...candidate}) => candidate),
    }));
    // Never call a conversion deficit a scrap declaration. Raw blanks
    // are not individual finished pieces. Reuse the complement ledger with
    // an explicit basis and its own snapshot in finished-piece units.
    const cuts=operations.some(op=>op.material) && of.status!=="ANNULE"
      ? (await readOperationReadinessTx(tx,ofId)).operations.flatMap(op=>
          op.blanks && op.blanks.missingPieces>0 ? [{operationId:op.id,phase:op.phase,label:op.label,...op.blanks}]:[])
      : []
    const limiting=cuts.sort((a,b)=>a.coveredPieces-b.coveredPieces || a.phase-b.phase)[0]
    const blankComplements=complements.filter(c=>c.status!=="ANNULE" && cuts.some(cut=>c.operationId===cut.operationId))
      .reduce((n,c)=>n+Number(c.quantity),0)
    const blankShortage=limiting ? {...limiting,
      coveredByComplements:blankComplements,
      toPrepare:limiting.cutClosed && !byAffairOnly && !shortfalls.length && !shortfall.assignments.length &&
        !shortfall.settlementPending && of.status!=="CLOTURE" ?
        Math.max(0, Math.min(limiting.missingPieces,of.launched-of.produced)-blankComplements):0
    } : null
    return { of, byAffairOnly, sortedTreatments, blankShortage, commercialShortfall, shortfall, shortfalls, assignments: shortfall.assignments,
        settlementPending: shortfall.settlementPending, candidateOrders: shortfalls[0]?.candidates ?? [],
        operations: operations.map(op => ({ ...op, remaining: Math.max(0, op.loss - op.covered) })), complements,
        version: materialPropertiesFingerprint({ of, operations, complements, sortedTreatments, blankShortage, shortfalls, assignments: shortfall.assignments }) };
}
// Explicit OF closure only. A fully returned population can still leave
// customer demand open. Never close a partial treatment as if it were complete.
export async function assertTreatmentClosureTx(tx:PoolClient, ofId:number, actor:number) {
  const { balances, pending } = await readSortedTreatmentBalances(tx,ofId,true);
  for (const phase of pending) {
    if (!balances.some(item => item.operationId===phase.id && !item.recorded) ||
        !await syncClosedSubcontractOperationTx(tx,phase.id,actor))
      throw new HttpError(409,"OF_SUBCONTRACT_RECONCILIATION_REQUIRED",
        `La phase ${phase.phase} reste à solder. Vérifiez les retours, le contrôle et le transfert des pièces bonnes.`,{operationId:phase.id});
  }
  if (!balances.length) return;
  if (!await shortfallSchemaAvailable(tx))
    throw new HttpError(409,"PRODUCTION_SHORTFALL_NOT_INSTALLED","Le registre de reprise est indisponible.");
  const losses = await readLossesTx(tx,ofId);
  if (losses.operations.some(op=>op.status!=="DONE"))
    throw new HttpError(409,"OF_SUBCONTRACT_RECONCILIATION_REQUIRED","Terminez les opérations restantes avant la clôture.");
  if (losses.settlementPending || losses.shortfalls.length)
    throw new HttpError(409,"OF_SUBCONTRACT_SHORTFALL_PENDING",
      losses.settlementPending ? "Terminez la mise au stock et la décision qualité avant de clôturer."
        : "Il reste des pièces à couvrir. Dans Opérations, créez un complément ou affectez le reliquat à un OF en cours.",
      { shortfalls:losses.shortfalls.map(({reference,quantity})=>({reference,quantity})) });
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
    if (body.basis === 'AFFAIRES') {
        if (!await shortfallSchemaAvailable(tx))
            throw new HttpError(409, 'PRODUCTION_SHORTFALL_NOT_INSTALLED', 'Le registre de reprise est indisponible.');
        const replay = await replayShortfall(tx,ofId,body,audit);
        if (replay) return replay;

        const orderIds = body.targetOfId ? [ofId,body.targetOfId] : [ofId];
        await tx.query('SELECT id FROM public.ordres_fabrication WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [orderIds]);
        if (body.targetOfId) await lockShortfallTarget(tx, body.targetOfId);
        const initial = await readLossesTx(tx,ofId);
        const selected = initial.shortfall.demands.find(d => d.allocationId===body.allocationId)
            ?? (!body.allocationId && initial.shortfall.demands.length===1 ? initial.shortfall.demands[0] : null);
        if (!selected)
            throw new HttpError(409,'PRODUCTION_SHORTFALL_CHANGED','Le reliquat de cette affaire a changé. Relisez le bilan.');
        await tx.query('SELECT id FROM public.commande_ligne WHERE id=$1 FOR UPDATE', [selected.lineId]);
        await tx.query('SELECT id FROM public.commande_ligne_affaire_allocation WHERE commande_ligne_id=$1 ORDER BY id FOR UPDATE', [selected.lineId]);
        const current = await readLossesTx(tx,ofId);
        const demand = current.shortfall.demands.find(d => d.allocationId===selected.allocationId);
        if (current.version !== body.expectedVersion || !demand || body.quantity>demand.quantity
            || current.operations.at(-1)?.id!==body.operationId)
            throw new HttpError(409,'PRODUCTION_SHORTFALL_CHANGED','Le reliquat ou la capacité a changé. Relisez le bilan.');
        if (body.targetOfId && !demand.candidates.some(t => t.id===body.targetOfId && t.remaining>=body.quantity))
            throw new HttpError(409,'PRODUCTION_SHORTFALL_CAPACITY','Quantité insuffisante sur l’OF de reprise.');
        return writeShortfallAssignment(tx,ofId,demand,body,audit);
    }
    const request = { ofId, ...(body.basis==='BLANKS'?{basis:'BLANKS'}:{}), operationId: body.operationId, quantity: body.quantity, reason: body.reason, actor: audit.user_id,
    };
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
    const current = await readLossesTx(tx, ofId);
    if (current.version !== body.expectedVersion)
        throw new HttpError(409, 'PRODUCTION_LOSS_CHANGED', 'Les pertes ou leurs compléments ont changé. Relisez le bilan.');
    if (current.byAffairOnly)
        throw new HttpError(409, "PRODUCTION_LOSS_ALLOCATION_REQUIRED",
            current.shortfalls.length
                ? "Choisissez l’affaire à couvrir dans les reliquats. Une création par phase enverrait les pièces au stock libre."
                : "Aucun reliquat à affecter. Terminez la mise au stock, puis vérifiez les besoins par affaire avant de créer un complément.");
    const operation = current.operations.find(op => op.id === body.operationId);
    if (!operation)
        throw new HttpError(404, 'OF_OPERATION_NOT_FOUND', 'Opération introuvable dans cet OF.');
    if(body.basis==="BLANKS"){
      const gap=current.blankShortage
      if(!gap || operation.id!==gap.operationId || !gap.cutClosed || operation.status!=="DONE" ||
          !Number.isSafeInteger(body.quantity) || body.quantity<1 || body.quantity>gap.toPrepare)
        throw new HttpError(409,"BLANK_COMPLEMENT_EXCEEDS_SHORTFALL","Le manque de bruts ne justifie plus cette quantité. Actualisez le bilan avant de confirmer.")
    } else assertDefinitiveLoss({ ...operation, quantity: body.quantity });
    const generated = await createRecursiveOrdresFabrication(tx, { source_type: 'MANUAL', commande_id: current.of.commande_id, commande_numero: null,
        commande_ligne_id: current.of.commande_ligne_id, livraison_affaire_id: current.of.affaire_id, client_id: current.of.client_id,
        root_article_id: current.of.article_id, root_piece_technique_id: current.of.piece_technique_id, root_pinned_version_id: current.of.piece_technique_version_id,
        qty_to_produce: body.quantity, user_id: audit.user_id, force_preparation: true });
    await tx.query(`INSERT INTO public.production_loss_complements(source_of_id,source_operation_id,complement_of_id,quantity,loss_snapshot,reason,request_key,request_payload,created_by)
      VALUES($1,$2::uuid,$3,$4,$5::jsonb,$6,$7::uuid,$8::jsonb,$9)`, [ofId, body.operationId, generated.root_of_id, body.quantity, JSON.stringify(body.basis==="BLANKS"?{...operation,basis:"BLANKS",blanks:current.blankShortage}:operation), body.reason, body.idempotencyKey, JSON.stringify(request), audit.user_id]);
    await preparationAudit(tx, audit, ofId, 'production.loss.complement', { operation, complement_of_id: generated.root_of_id, quantity: body.quantity, reason: body.reason });
    await preparationAudit(tx, audit, generated.root_of_id, 'production.of.create', { source_of_id: ofId, source_operation_id: body.operationId, quantity: body.quantity, reason: body.reason, preparation_required: true });
    return { ofId: generated.root_of_id, replayed: false };
}
