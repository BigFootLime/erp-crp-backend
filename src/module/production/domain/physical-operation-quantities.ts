import { HttpError } from "../../../utils/httpError";

export type PhysicalConversion = { input: number; output: number };

export function physicalOutputForInput(input: number, conversion: PhysicalConversion | null): number {
  return conversion ? Math.floor(input / conversion.input) * conversion.output : input;
}

/** Work back from the finished quantity. Each phase keeps its own output unit. */
export function physicalOperationTargets(
  operations: ReadonlyArray<{ id: string; conversion: PhysicalConversion | null }>,
  finishedQuantity: number,
): Map<string, number> {
  const targets = new Map<string, number>();
  let required = finishedQuantity;

  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    targets.set(operation.id, required);
    if (operation.conversion) {
      required = Math.ceil(required / operation.conversion.output) * operation.conversion.input;
      if (!Number.isSafeInteger(required)) {
        throw new HttpError(422, "PHYSICAL_CONVERSION_QUANTITY_OVERFLOW", "Les conversions de la gamme dépassent la quantité physique calculable.");
      }
    }
  }

  return targets;
}
