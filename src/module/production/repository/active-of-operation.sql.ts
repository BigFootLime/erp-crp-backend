/**
 * The current route includes legacy, unversioned operations. Revision history,
 * historical pointages and material evidence deliberately don't use this filter.
 */
export function activeOfOperationSql(alias: "op" | "operation" | "of_operations" | "slot_op") {
  return `(${alias}.revision_id IS NULL OR EXISTS (
    SELECT 1 FROM public.of_revisions active_rev
    WHERE active_rev.id = ${alias}.revision_id AND active_rev.of_id = ${alias}.of_id
      AND active_rev.statut = 'ACTIVE'
  ))`;
}
