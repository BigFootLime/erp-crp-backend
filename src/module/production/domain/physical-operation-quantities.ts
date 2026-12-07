import { HttpError } from "../../../utils/httpError";

export type PhysicalConversion = { input: number; output: number };

export function physicalOutputForInput(input: number, conversion: PhysicalConversion | null): number {
  return conversion ? Math.floor(input / conversion.input) * conversion.output : input;
}

/** Work back from the finished quantity. Each phase keeps its own output unit. */
export function physicalOperationTargets(
  operations: ReadonlyArray<{ id: string; conversion: PhysicalConversion | null }>,
  finishedQuantity: number,
  barYield: ReturnType<typeof barMachiningYield> = null,
): Map<string, number> {
  const targets = new Map<string, number>();
  let required = finishedQuantity;

  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    // The legacy bar yield only changes the cut, never upstream targets.
    targets.set(operation.id, barYield?.cutId === operation.id
      ? Math.ceil(required / barYield.conversion.output) : required);
    if (operation.conversion) {
      required = Math.ceil(required / operation.conversion.output) * operation.conversion.input;
      if (!Number.isSafeInteger(required)) {
        throw new HttpError(422, "PHYSICAL_CONVERSION_QUANTITY_OVERFLOW", "Les conversions de la gamme dépassent la quantité physique calculable.");
      }
    }
  }

  return targets;
}

type Stage = { id: string; kind: string | null | undefined; conversion: PhysicalConversion | null };
type Material = { operationId: string | null; debitRule: { form: string; piecesPerBlank?: number } | null };
type Edge = { predecessor: string; successor: string };

/** Legacy routes can carry the yield only on the bar. Transfer records remain in
 * whole blanks. Convert once, at the entry to the directly linked machining step. */
export function barMachiningYield(
  route: readonly Stage[], needs: readonly Material[], edges: readonly Edge[],
) {
  if (route.some(stage => stage.conversion)) return null;
  const cuts = route.filter(stage => stage.kind === "DECOUPE");
  if (cuts.length !== 1) return null;
  const cut = cuts[0];
  const next = route[route.indexOf(cut) + 1];
  if (!next || !["TOURNAGE", "FRAISAGE", "REPRISE"].includes(next.kind ?? "")) return null;
  const outgoing = edges.filter(e => e.predecessor === cut.id);
  if (outgoing.length !== 1 || outgoing[0].successor !== next.id ||
      edges.filter(e => e.successor === next.id).length !== 1) return null;
  const materials = needs.filter(n => n.operationId === cut.id);
  const yieldPerBlank = materials[0]?.debitRule?.piecesPerBlank;
  if (!yieldPerBlank || !Number.isSafeInteger(yieldPerBlank) || yieldPerBlank <= 1 ||
      !materials.every(n => n.debitRule?.form === "BAR" && n.debitRule.piecesPerBlank === yieldPerBlank)) return null;
  return { cutId: cut.id, successorId: next.id, conversion: {input: 1, output: yieldPerBlank} };
}
