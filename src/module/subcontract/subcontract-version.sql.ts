/**
 * An internal work copy keeps the approved external drawing. A new customer
 * import (including a reissue under the same index) starts its own lineage.
 * This only resolves the article. Its PDF still needs an explicit GED link on
 * the selected technical version and a valid scan before it can be supplied.
 */
export const SAME_INTERNAL_DRAWING_SQL = `
  target.copied_from_version_id=source.id AND target.change_level='MINOR'
  AND target.client_plan_import IS FALSE
  AND target.piece_technique_id=source.piece_technique_id
  AND upper(trim(COALESCE(target.indice_externe_original,target.indice)))=upper(trim(COALESCE(source.indice_externe_original,source.indice)))
  AND NULLIF(trim(target.plan_reference),'') IS NOT DISTINCT FROM NULLIF(trim(source.plan_reference),'')
  AND target.plan_version IS NOT DISTINCT FROM source.plan_version
  AND target.sans_version IS NOT DISTINCT FROM source.sans_version`;

// One primary-key lookup per internal revision. UNION also terminates if old
// imported metadata ever points back to an already visited version.
export function compatibleSubcontractVersionsSql(parameter: string) {
  if (!/^\$[1-9]\d*$/.test(parameter)) throw new TypeError("Expected a PostgreSQL parameter");
  return `WITH RECURSIVE compatible(id) AS (
    SELECT id FROM public.piece_technique_versions WHERE id=${parameter}::uuid
    UNION
    SELECT source.id FROM compatible c
    JOIN public.piece_technique_versions target ON target.id=c.id
    JOIN public.piece_technique_versions source ON ${SAME_INTERNAL_DRAWING_SQL}
  ) SELECT id FROM compatible`;
}
