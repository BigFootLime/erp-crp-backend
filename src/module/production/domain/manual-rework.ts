import type { Workstation } from "./workstation-defaults"

type ReworkRoute = {
  type_operation?: string | null
  machine_family_code?: string | null
  machine_id?: string | null
  machine_ids?: readonly string[] | null
}
export type ReworkCentre = {
  code?: string | null
  type_cf?: string | null
  machine_family_code?: string | null
  statut?: string | null
  archived_at?: unknown
}

function manualRoute(op: ReworkRoute): boolean {
  return op.type_operation === "REPRISE" && !op.machine_family_code?.trim() &&
    !op.machine_id && (op.machine_ids == null || (Array.isArray(op.machine_ids) && !op.machine_ids.length))
}

function labourCentre(code?: string | null, kind?: string | null): boolean {
  return code?.trim().toUpperCase() === "CF-MAIN-OEUVRE" || kind?.trim().toUpperCase() === "MAIN_OEUVRE"
}

/** Infer manual work from the trusted cost centre, never from a missing machine alone. */
export function isManualRework(op: ReworkRoute, centre?: ReworkCentre | null): boolean {
  return manualRoute(op) && centre?.statut === "ACTIF" && !centre.archived_at &&
    !centre.machine_family_code?.trim() && labourCentre(centre.code, centre.type_cf)
}

export function resolveManualReworkPoste(postes: readonly Workstation[]): Workstation | null {
  const match = postes.filter(p => p.code.trim().toUpperCase() === "MAIN_OEUVRE" &&
    p.is_active && !p.archived_at && !p.machine_id)
  return match.length === 1 ? match[0] : null
}

/** A frozen routing must remain readable after renaming or retiring a cost centre. */
export function isFrozenManualRework(op?: (ReworkRoute & { cf_code?: string | null; cf_type?: string | null }) | null): boolean {
  return !!op && manualRoute(op) && labourCentre(op.cf_code, op.cf_type)
}

export function frozenManualReworkSql(ref: "frozen.value" | "value") {
  return `(COALESCE(${ref}->>'type_operation','')='REPRISE'
    AND NULLIF(btrim(${ref}->>'machine_family_code'),'') IS NULL
    AND NULLIF(${ref}->>'machine_id','') IS NULL
    AND COALESCE(NULLIF(${ref}->'machine_ids','null'::jsonb),'[]'::jsonb)='[]'::jsonb
    AND (upper(btrim(COALESCE(${ref}->>'cf_code','')))='CF-MAIN-OEUVRE'
      OR upper(btrim(COALESCE(${ref}->>'cf_type','')))='MAIN_OEUVRE'))`
}
