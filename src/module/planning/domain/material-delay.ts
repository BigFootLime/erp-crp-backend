import type { CentralTask, DemandCoverage } from '../types/planning-central.types';
import type { projectMaterialCoverage, PlanningCoverage } from './planning-material-coverage';
import { materialForecastAvailability } from './material-forecast';

type Need = Parameters<typeof projectMaterialCoverage>[0]['needs'][number];
export type MaterialSignals = Map<string, {
  availableAt: string | null;
  firstAt: string | null;
  held: boolean;
  announced: boolean;
  unconfirmedDay: string | null;
}>;

/** Collect only unmet needs for their actual cutting operation, even when a
 * filtered page contains only a successor. Physical stock has already passed
 * the reservation, quality, owner and whole-blank checks of production. */
export function collectMaterialDelay(signals: MaterialSignals, need: Need, supply: DemandCoverage,
  coverage: PlanningCoverage, now: string, firstBlanks = 1) {
  if (!need.operationId || need.required - need.consumed - supply.usableReserved <= 1e-8) return;
  const taskId = 'op:' + need.operationId;
  const previous = signals.get(taskId);
  // A dispatched PO may have a requested date but no supplier acknowledgement.
  // Never reuse draft, incompatible, cancelled or already received quantities.
  const acknowledged = new Set(need.promises.filter(order =>
    order.statut === 'ACCUSE_RECU' || order.statut === 'PARTIELLEMENT_RECUE'
  ).map(order => 'purchase:' + order.id + ':future'));
  const assigned = coverage.sources.filter(source => source.scope === 'ASSIGNED' &&
    supply.sourceIds.includes(source.id) && (source.state === 'EXPECTED' || source.state === 'DRAFT'));
  const promises = assigned.filter(source => source.state === 'EXPECTED' && source.usable &&
    (acknowledged.has(source.id) || source.id.startsWith('customer:'))
  ).map(source => ({quantity: source.quantity, date: source.availableAt}));
  // A requested date may already exceed the reservation even if the shorter
  // catalogue lead time still fits. Show uncertainty without asserting an ETA.
  const unconfirmedDay = assigned.reduce<string | null>((latest, source) => {
    const day = source.availableAt?.slice(0, 10);
    return day && (!latest || day > latest) ? day : latest;
  }, previous?.unconfirmedDay ?? null);
  const held = supply.receivedBlocked > 0 || supply.reservedBlocked > 0;
  // The canonical projection can also reject a previous routing or unresolved
  // quality issue. A date on the PO alone cannot override that decision.
  const remaining = need.required - need.consumed;
  const dateFor = (required: number) => !held && supply.availableAt ? materialForecastAvailability({
    required, consumed: 0, reserved: supply.usableReserved, blocked: 0, preparation: [], promises, now,
  }).date : null;
  const date = dateFor(remaining);
  const blank = need.debitRule ? need.debitRule.unitsPerBlank + need.debitRule.kerfPerBlank : 0;
  const firstAt = blank > 0 ? dateFor(Math.min(remaining, blank * firstBlanks)) : supply.usableReserved > 0 ? now : date;
  const later = (a: string | null | undefined, b: string | null) =>
    a === null || b === null ? null : a && a > b ? a : b;
  signals.set(taskId, {
    availableAt: later(previous?.availableAt, date),
    firstAt: later(previous?.firstAt, firstAt),
    held: held || !!previous?.held,
    announced: !!previous?.announced || promises.length > 0, unconfirmedDay,
  });
  return date;
}

export type MaterialDelays = Map<string, NonNullable<CentralTask['materialImpact']> | null>;

/** A null entry means the commitment now fits but the persisted forecast is
 * absent or predates the new supply. Refresh that chain without a false alarm. */
export function materialDelays(tasks: CentralTask[], signals: MaterialSignals): MaterialDelays {
  const result: MaterialDelays = new Map();
  for (const task of tasks) {
    const signal = signals.get(task.id);
    if (!signal || (task.view !== 'cutting' && task.operationType !== 'DECOUPE') || !task.committed || task.commitment === 'DONE' ||
        task.readiness !== 'READY' || (task.good + task.scrap >= task.quantity && !task.rework)) continue;
    const {availableAt, firstAt, held, announced} = signal;
    const start = Date.parse(task.committed.start);
    if (availableAt && Date.parse(availableAt) <= start) {
      if (!task.forecast || Date.parse(task.forecast.start) < start) result.set(task.id, null);
      continue;
    }
    const estimateLate = task.earliestStart && Date.parse(task.earliestStart) > start;
    const requestedLate = signal.unconfirmedDay && Date.parse(signal.unconfirmedDay) > start;
    if (!availableAt && !held && !announced && !estimateLate && !requestedLate) continue;
    // A timely first slice is not evidence that the whole batch can finish.
    const partial = task.commitment === 'STARTED' || (firstAt && Date.parse(firstAt) <= start);
    const status = !availableAt ? 'UNCONFIRMED' : partial ? 'PARTIAL' : 'BLOCKED';
    const message = held ? 'Matière en attente de libération ou d’affectation. Date du solde inconnue.'
      : !availableAt ? 'La date de couverture de toute la découpe reste à confirmer.'
      : partial ? 'La couverture matière est partielle. Le solde de la découpe est décalé.'
      : 'Découpe bloquée au créneau réservé. La matière est annoncée après le début prévu.';
    result.set(task.id, {status, availableAt, message, affected: 0, completion: null});
  }
  return result;
}
