export type PlannedOperationDurationInput = Readonly<{
  setupHours: number;
  unitHours: number;
  baseQuantity: number;
  launchedQuantity: number;
  coefficient: number;
}>;

function finiteNonNegative(value: number, field: keyof PlannedOperationDurationInput): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number`);
  }
  return value;
}

/**
 * Canonical scheduling load:
 * setup + unit time × gamme base quantity × OF launched quantity × coefficient.
 * Inputs are decimal hours; the output is rounded once to whole minutes.
 */
export function computePlannedOperationDurationMinutes(input: PlannedOperationDurationInput): number {
  const setupHours = finiteNonNegative(input.setupHours, "setupHours");
  const unitHours = finiteNonNegative(input.unitHours, "unitHours");
  const baseQuantity = finiteNonNegative(input.baseQuantity, "baseQuantity");
  const launchedQuantity = finiteNonNegative(input.launchedQuantity, "launchedQuantity");
  const coefficient = finiteNonNegative(input.coefficient, "coefficient");
  return Math.round((setupHours + unitHours * baseQuantity * launchedQuantity * coefficient) * 60);
}

/** Fixed SQL aliases only. Monetary calculations use the exact hours and
 * round the extended cost. Only scheduling rounds the result to minutes. */
export function plannedOperationHoursSql(
  quantity: "o.quantite_lancee" | "ofa.quantite_lancee" | "dl.quantite" | "phase_target.quantity",
  operation: "op" | "operation" = "op",
): string {
  return `(${operation}.tp + ${operation}.tf_unit * ${operation}.qte * ${quantity} * ${operation}.coef)`;
}

/** Read a confirmed physical quantity for the current phase only. Older
 * revisions outside the active route keep their original fallback. */
export function phaseDurationSql(parameter: "$3" | "$4") {
  const hours = plannedOperationHoursSql("phase_target.quantity")
  return {
    columns: `${hours}::float8 AS temps_total_planned,
        ROUND(GREATEST(0, ${hours}) * 60)::int AS planned_duration_minutes`,
    join: `CROSS JOIN LATERAL (
          SELECT COALESCE((${parameter}::jsonb ->> op.id::text)::numeric, o.quantite_lancee) AS quantity
        ) phase_target`,
  }
}

export const PLANNED_OPERATION_HOURS_SQL = plannedOperationHoursSql("o.quantite_lancee");
export const PLANNED_OPERATION_DURATION_MINUTES_SQL = `
  ROUND(GREATEST(0, ${PLANNED_OPERATION_HOURS_SQL}
  ) * 60)::int
`;
