import { sourceHash } from './preparation-rules';

export type ProgrammingPreparation = {
  version_id: string; operation_hash: string; estimated_hours: number;
  prepared_at: string; prepared_by: number;
  mode?: 'REQUIRED' | 'NOT_REQUIRED'; reason?: string;
  inherited_from_of_id?: number;
};
export function needsProgramming(operation: {type_operation?: string | null; cf_id: string | null}, centres: Map<string, string>) {
  const label = `${operation.type_operation ?? ''} ${centres.get(operation.cf_id ?? '') ?? ''}`
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z]/g,' ');
  return /\b(?:FRAISAGE|TOURNAGE)\b/.test(label);
}
// Keep the full validation of manufacturing data, including the machine, programme,
// setup and task durations. Audit and cost recalculations are not CNC changes.
const accountingOrAudit = new Set([
  "origine_temps","updated_at","updated_by","created_at","created_by","prix","prix_vente_horaire","taux_horaire",
  "taux_horaire_source","taux_horaire_effective_at","cf_rate_id","cout_mo",
])
export function programmingSourceHash(operation: object) {
  return sourceHash(Object.fromEntries(Object.entries(operation).filter(([field])=>!accountingOrAudit.has(field))))
}

export function programmingPreparationCurrent(operation: object, versionId: string | null, saved?: ProgrammingPreparation) {
  return Boolean(saved && saved.version_id === versionId && (saved.operation_hash === programmingSourceHash(operation) || saved.operation_hash === sourceHash(operation))
    && (saved.mode === 'NOT_REQUIRED' ? (saved.reason?.trim().length ?? 0) >= 3 : Number.isFinite(saved.estimated_hours) && saved.estimated_hours > 0));
}
