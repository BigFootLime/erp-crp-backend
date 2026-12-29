import { HttpError } from "../../../utils/httpError";

type FrozenDefinition = Record<string, unknown>;

export type MachiningGroupOperation = {
  id: string;
  of_id: number;
  phase: number;
  label: string;
  active: boolean;
  started: boolean;
  finished: boolean;
  available: boolean;
  type: string | null;
  definition: FrozenDefinition | null;
  setup: number;
  unit: number;
  base: number;
  coefficient: number;
};

export type CommonMachiningOperation = {
  base_operation_id: string;
  base_operation_finished: boolean;
  additional_operation_id: string;
  phase: number;
  label: string;
};

export const MACHINING_OPERATION_TYPES: readonly string[] = ["FRAISAGE", "TOURNAGE", "REPRISE", "USINAGE"];

export function isMachiningOperation(type: string | null) {
  return type !== null && MACHINING_OPERATION_TYPES.includes(type);
}

export function machiningSignature(operation: MachiningGroupOperation) {
  const definition = operation.definition;
  if (!definition || !isMachiningOperation(operation.type)) return null;
  const programs = definition.programmes_complementaires ?? [];
  if (!Array.isArray(programs) || programs.some(program => typeof program !== "string" || !program.trim())) return null;
  const machineIds: unknown = definition.machine_ids;
  return JSON.stringify([
    operation.type, operation.label.trim(), definition.machine_family_code ?? null,
    definition.machine_id ?? null, Array.isArray(machineIds) ? [...machineIds].sort() : [],
    definition.numero_programme ?? null, programs, definition.programme_ponctuel ?? null,
    definition.cf_id ?? null, definition.consignes ?? null,
    operation.setup, operation.unit, operation.base, operation.coefficient,
    definition.tp ?? null, definition.tf_unit ?? null, definition.qte ?? null, definition.coef ?? null,
  ]);
}

export function evaluateMachiningGrouping(
  base: MachiningGroupOperation[],
  additional: MachiningGroupOperation[],
  baseDispatched: boolean,
  additionalDispatched: boolean,
  additionalPreviouslyExecuted: boolean,
) {
  const firstMachiningPhase = Math.min(...base.filter(operation =>
    operation.active && operation.available && isMachiningOperation(operation.type)).map(operation => operation.phase));
  const baseMachiningStarted = base.some(operation =>
    operation.started && operation.phase <= firstMachiningPhase && isMachiningOperation(operation.type));
  const baseDispatchUncertain = !baseDispatched && base.some(operation =>
    operation.started && (operation.type === "SOUS_TRAITANCE" || operation.type === "TRAITEMENT" || operation.type === null));
  const baseMachiningUncertain = !baseMachiningStarted && base.some(operation => operation.started && operation.type === null);

  if ((baseDispatched || baseDispatchUncertain) && (baseMachiningStarted || baseMachiningUncertain)) {
    if (baseDispatched && baseMachiningStarted)
      throw new HttpError(409, "MACHINING_GROUP_BASE_TOO_LATE", "L’usinage de l’OF de base a commencé et des pièces sont déjà parties en sous-traitance.");
    throw new HttpError(409, "MACHINING_GROUP_HISTORY_UNCERTAIN", "L’historique de l’OF de base ne permet pas de vérifier son départ ou son début d’usinage.");
  }
  if (additionalDispatched || additionalPreviouslyExecuted || additional.some(operation => operation.started))
    throw new HttpError(409, "MACHINING_GROUP_ADDITIONAL_STARTED", "L’OF à rattacher a déjà commencé. Son exécution doit rester indépendante.");

  const availableAdditional = new Map(additional.filter(operation => operation.active && operation.available)
    .map(operation => [operation.phase, operation]));
  const operations: CommonMachiningOperation[] = [];
  for (const operation of base) {
    if (!operation.active || !operation.available) continue;
    const next = availableAdditional.get(operation.phase);
    if (!next) continue;
    const signature = machiningSignature(operation);
    if (signature && signature === machiningSignature(next)) {
      operations.push({
        base_operation_id: operation.id, base_operation_finished: operation.finished, additional_operation_id: next.id,
        phase: operation.phase, label: operation.label,
      });
    }
  }
  if (!operations.length)
    throw new HttpError(409, "MACHINING_GROUP_NO_COMMON_OPERATION", "Aucune phase d’usinage commune. Comparez les programmes dans l’ordre, les consignes, les machines et les temps des deux OF.");
  return { baseMachiningStarted, baseDispatchUncertain, baseMachiningUncertain, operations };
}
