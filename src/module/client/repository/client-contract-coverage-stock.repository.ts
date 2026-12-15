import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import { formatCumpDecimal, parseCumpDecimal } from '../../stock/domain/cump-decimal';
import { readOperationalLotQualityEligibility } from '../../qualite/repository/quality-operational-gate.repository';
import type { ContractCoverageDemand, ContractCoverageIssue, ContractCoverageSupply } from '../types/client-contract-coverage.types';

type Queryer = Pick<PoolClient, 'query'>;
type Position = { position_id: string; stock_level_id: string; stock_batch_id: string | null;
  article_id: string; unit: string; lot_id: string | null; lot_code: string | null;
  lane: string | null; source_scope: string; historical_pf_opening: boolean; physical_qty: string; usable_physical: string;
  reserved_qty: string; unreserved_qty: string; unexplained_reserved_qty: string };
type Reservation = { id: string; source_scope: string | null; lot_id: string; stock_level_id: string | null; stock_batch_id: string | null;
  order_line_id: string | null; allocation_id: string | null; quantity: string };
const minimum = (a: bigint, b: bigint) => a < b ? a : b;
const positive = (a: bigint) => a > 0n ? a : 0n;

export const CONTRACT_COVERAGE_POSITIONS_SQL = `SELECT p.position_id::text,p.stock_level_id::text,p.stock_batch_id::text,
  p.article_id::text,upper(btrim(p.unit)) AS unit,p.lot_id::text,p.lot_code,p.lane,p.source_scope,
  CASE WHEN p.source_scope='OLD' THEN EXISTS (
    SELECT 1 FROM public.stock_movements m
    JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=p.lot_id AND ml.qty>0
    JOIN public.lots lot ON lot.id=p.lot_id AND lot.article_id=p.article_id
    JOIN public.articles article ON article.id=lot.article_id AND article.article_category='fabrique'
    WHERE m.stock_batch_id=p.stock_batch_id AND m.article_id=p.article_id
      AND m.status='POSTED' AND m.movement_type='IN' AND m.qty>0
      AND m.source_document_type='CERP_HISTORICAL_OPENING' AND m.reason_code='HISTORICAL_OPENING'
      AND lot.lot_status='LIBERE' AND lot.origin_stock_scope='OLD'
      AND NOT EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes receipt WHERE receipt.lot_id=lot.id)
  ) ELSE false END AS historical_pf_opening,
  p.physical_qty::text,p.reserved_qty::text,p.unreserved_qty::text,p.unexplained_reserved_qty::text,
  GREATEST(p.physical_qty-COALESCE(batch.qty_depreciated,level.qty_depreciated),0)::text AS usable_physical
  FROM public.v_stock_lane_positions_1028 p JOIN public.stock_levels level ON level.id=p.stock_level_id
  LEFT JOIN public.stock_batches batch ON batch.id=p.stock_batch_id
  WHERE p.article_id=ANY($1::uuid[]) ORDER BY p.lot_id,p.position_id LIMIT 1001`;
export const CONTRACT_COVERAGE_RESERVATIONS_SQL = `SELECT r.id::text,r.source_scope,r.lot_id::text,r.stock_level_id::text,
  r.stock_batch_id::text,r.commande_ligne_id::text AS order_line_id,
  r.commande_ligne_affaire_allocation_id::text AS allocation_id,
  GREATEST(r.qty_reserved-COALESCE(r.qty_consumed,0),0)::text AS quantity
  FROM public.stock_reservations r WHERE r.lot_id=ANY($1::uuid[]) AND r.status='ACTIVE'
    AND (r.expires_at IS NULL OR r.expires_at>now()) ORDER BY r.created_at,r.id LIMIT 4001`;

/** The existing quality gate uses numbers. Truncate its budget at 0.001; never round release upwards. */
function qualityBudget(value: number): bigint {
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000)
    throw new HttpError(422, 'CONTRACT_COVERAGE_QUALITY_SCOPE_TOO_LARGE', 'Le budget qualité du lot dépasse le périmètre du calcul.');
  return parseCumpDecimal((Math.floor(value * 1000) / 1000).toFixed(3));
}

export async function readContractCoverageStock(db: Queryer, articleIds: readonly string[],
  scope?: { contractId: string; demands: readonly ContractCoverageDemand[] }) {
  // The contract calculation alone reconciles OLD commitments. A bound source
  // is never a new quality release or a free position for another demand.
  const firmByLine = new Map<string, ContractCoverageDemand[]>();
  for (const demand of scope?.demands ?? []) {
    if (demand.kind !== 'FIRM' || !demand.order_line_id) continue;
    const entries = firmByLine.get(demand.order_line_id) ?? [];
    entries.push(demand);
    firmByLine.set(demand.order_line_id, entries);
  }
  const positions = (await db.query<Position>(CONTRACT_COVERAGE_POSITIONS_SQL, [articleIds])).rows;
  const lotIds = [...new Set(positions.flatMap(p => p.lot_id ? [p.lot_id] : []))];
  if (positions.length > 1000 || lotIds.length > 200)
    throw new HttpError(422, 'CONTRACT_COVERAGE_SCOPE_TOO_LARGE', 'La synthèse dépasse 1 000 positions ou 200 lots. Aucune couverture partielle n’a été produite.');
  const reservations = (await db.query<Reservation>(CONTRACT_COVERAGE_RESERVATIONS_SQL, [lotIds])).rows;
  if (reservations.length > 4000) throw new HttpError(422, 'CONTRACT_COVERAGE_SCOPE_TOO_LARGE', 'La synthèse dépasse 4 000 réservations.');
  const sources: ContractCoverageSupply[] = [], issues: ContractCoverageIssue[] = [];
  if (positions.some(p => !p.lot_id && parseCumpDecimal(p.usable_physical) > 0n))
    issues.push({ code: 'UNIDENTIFIED_STOCK_EXCLUDED', message: 'Le stock sans lot identifié nécessite une revue et reste exclu.' });
  function review(reservation: Reservation) {
    if (!scope || !reservation.order_line_id || !parseCumpDecimal(reservation.quantity)) return;
    if (!firmByLine.get(reservation.order_line_id)?.some(d => d.contract_id === scope.contractId)) return;
    issues.push({ code: 'FIRM_RESERVATION_REVIEW_REQUIRED', reference_id: reservation.id,
      message: 'Une réservation active de cet appel ne concorde pas avec le stock utilisable. Vérifiez le lot et son affectation avant de relancer la fabrication.' });
  }
  for (const lotId of lotIds.sort()) {
    const lotPositions = positions.filter(p => p.lot_id === lotId);
    const physical = lotPositions.reduce((sum, p) => sum + parseCumpDecimal(p.usable_physical), 0n);
    const lotReservations = reservations.filter(r => r.lot_id === lotId);
    if (!physical) {
      lotReservations.forEach(review);
      continue;
    }
    const quantity = Number(formatCumpDecimal(physical));
    if (quantity > 1_000_000_000) throw new HttpError(422, 'CONTRACT_COVERAGE_SCOPE_TOO_LARGE', 'La quantité physique d’un lot dépasse le périmètre du calcul.');
    const decision = await readOperationalLotQualityEligibility({ client: db, lotId, qty: quantity,
      unit: lotPositions[0].unit, purpose: 'RESERVE' });
    let freeBudget = qualityBudget(decision.available);
    const historicalOpeningOnly = Boolean(scope)
      && !decision.evidence.control_ids.length && !decision.evidence.receipt_admission_ids?.length
      && !decision.evidence.receipt_portion_ids?.length
      && !decision.evidence.subcontract_return_line_ids?.length
      && decision.eligibility.blocks.every(block => block.code === 'QTY_NOT_RELEASED');
    const activeQuantity = lotReservations.reduce((sum, r) => sum + parseCumpDecimal(r.quantity), 0n);
    const otherCommitments = positive(qualityBudget(decision.already_committed_qty) - activeQuantity);
    let reservedBudget = positive(qualityBudget(decision.eligibility.qty_allowed) - otherCommitments);
    const physicalRemaining = new Map(lotPositions.map(p => [p.position_id,
      minimum(parseCumpDecimal(p.reserved_qty), parseCumpDecimal(p.usable_physical))]));
    for (const reservation of lotReservations) {
      const position = lotPositions.find(p => p.stock_level_id === reservation.stock_level_id
        && p.stock_batch_id === reservation.stock_batch_id);
      const pending = parseCumpDecimal(reservation.quantity);
      const committed = minimum(reservedBudget, pending);
      reservedBudget -= committed;
      if (!position || (position.source_scope !== 'NEW' && (!scope || position.source_scope !== 'OLD'))) {
        review(reservation);
        if (committed && reservation.order_line_id) issues.push({ code: 'RESERVED_STOCK_REVIEW_REQUIRED',
          message: 'Une réservation historique ou sans position physique fiable nécessite une revue.' });
        continue;
      }
      const historical = position.source_scope === 'OLD';
      const remaining = physicalRemaining.get(position.position_id)!;
      const available = minimum(remaining, pending);
      physicalRemaining.set(position.position_id, remaining - available);
      if (historical && (!position.historical_pf_opening || reservation.source_scope !== 'OLD'
        || parseCumpDecimal(position.unexplained_reserved_qty, true) !== 0n
        || !reservation.order_line_id || !reservation.allocation_id
        || !firmByLine.get(reservation.order_line_id)?.some(d => d.allocation_id === reservation.allocation_id
          && d.article_id === position.article_id && d.unit.trim().toUpperCase() === position.unit))) {
        review(reservation);
        continue;
      }
      const accepted = historical && historicalOpeningOnly ? available : minimum(committed, available);
      if (accepted < pending) review(reservation);
      if (!accepted || !reservation.order_line_id) continue;
      sources.push({ id: `reservation:${reservation.id}`, kind: 'RESERVED', article_id: position.article_id,
        unit: position.unit, quantity: formatCumpDecimal(accepted), available_date: null,
        order_line_id: reservation.order_line_id, allocation_id: reservation.allocation_id,
        reference_id: reservation.id, label: position.lot_code ?? 'Lot réservé' });
    }
    for (const position of lotPositions) {
      if (position.lane !== 'FREE' || position.source_scope !== 'NEW') continue;
      if (parseCumpDecimal(position.unexplained_reserved_qty, true) !== 0n) {
        issues.push({ code: 'UNEXPLAINED_RESERVATION_EXCLUDED', message: 'Une réserve inexpliquée exclut sa position du stock libre.' }); continue;
      }
      const accepted = minimum(freeBudget, parseCumpDecimal(position.unreserved_qty));
      if (!accepted) continue;
      freeBudget -= accepted;
      sources.push({ id: `stock:${position.position_id}`, kind: 'FREE', article_id: position.article_id,
        unit: position.unit, quantity: formatCumpDecimal(accepted), available_date: null,
        order_line_id: null, allocation_id: null, reference_id: lotId, label: position.lot_code ?? 'Lot libre' });
    }
    if (decision.eligibility.blocks.some(block => block.code !== 'QTY_NOT_RELEASED'))
      issues.push({ code: 'QUALITY_BLOCKED_STOCK_EXCLUDED', message: 'Des pièces bloquées par la qualité restent exclues du stock disponible.' });
  }
  return { sources, issues };
}
