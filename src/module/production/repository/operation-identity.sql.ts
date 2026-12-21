/** Shared projection for detail, operator candidates and readiness.
 * Uses only the order's own version when the technical snapshot predates plan identity. */
export type OperationIdentity = {
  plan_reference: string | null
  indice_externe: string | null
  designation_piece: string | null
}

export const OPERATION_IDENTITY_SQL = `
  COALESCE(NULLIF(o.technical_snapshot#>>'{version,plan_reference}', ''),
           NULLIF(o.technical_snapshot->>'pieceReference',''), identity_version.plan_reference,
           o.technical_snapshot#>>'{piece,code}',identity_piece.code_piece) AS plan_reference,
  COALESCE(o.technical_snapshot#>>'{version,indice_externe}',o.technical_snapshot#>>'{version,indice}',
           o.technical_snapshot->>'pieceIndice', identity_version.indice) AS indice_externe,
  COALESCE(o.technical_snapshot#>>'{piece,designation}',o.technical_snapshot->>'pieceDesignation',
           identity_piece.designation) AS designation_piece`

export const OPERATION_IDENTITY_JOINS = `
  LEFT JOIN public.piece_technique_versions identity_version ON identity_version.id=o.piece_technique_version_id
  LEFT JOIN public.pieces_techniques identity_piece ON identity_piece.id=o.piece_technique_id`

export function phaseIdentity(row?: OperationIdentity | null): OperationIdentity {
  return {
    plan_reference: row?.plan_reference ?? null,
    indice_externe: row?.indice_externe ?? null,
    designation_piece: row?.designation_piece ?? null,
  }
}
