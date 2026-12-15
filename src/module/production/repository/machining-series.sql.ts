/** The optional pointer is absent on installations with simple links only.
 * Resolve it on the operation, never on planning_events, so event lookups remain indexed. */
export function planningOwner(alias: "op" | "op2" | "p" | "phase" | "peer" | "operation") {
  return `COALESCE((to_jsonb(${alias})->>'machining_series_leader_id')::uuid,${alias}.id)`
}
