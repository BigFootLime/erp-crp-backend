import { z } from "zod";

export const LABOUR_OPERATION_TYPES = ["MICROBILLAGE", "POLISSAGE", "GRAVURE_LASER"] as const;
export const WORKSTATION_TYPES = ["DECOUPE", "CONTROLE", "EMBALLAGE", "LAVAGE", "ASSEMBLAGE", "MONTAGE", ...LABOUR_OPERATION_TYPES, "AUTRE"] as const;
export type WorkstationType = typeof WORKSTATION_TYPES[number];
export const WORKSTATION_LABELS: Record<WorkstationType, string> = {
  DECOUPE: "Découpe", CONTROLE: "Contrôle", EMBALLAGE: "Emballage", LAVAGE: "Lavage", ASSEMBLAGE: "Assemblage", MONTAGE: "Montage", AUTRE: "Autre opération manuelle",
  MICROBILLAGE: "Microbillage", POLISSAGE: "Polissage", GRAVURE_LASER: "Gravure laser",
};
export const WORKSTATION_SETTING = "production.workstation_defaults";
export const workstationDefaultsSchema = z.object({
  postes: z.object(Object.fromEntries(WORKSTATION_TYPES.map(type => [type, z.string().uuid().nullable().optional()])) as Record<WorkstationType, z.ZodOptional<z.ZodNullable<z.ZodString>>>).strict(),
  programmer_user_ids: z.array(z.number().int().positive()).max(200).refine(ids => new Set(ids).size === ids.length, "Un programmeur ne doit apparaître qu’une fois."),
}).strict();
export type WorkstationDefaults = z.infer<typeof workstationDefaultsSchema>;
export type Workstation = { id: string; code: string; label: string; machine_id: string | null; is_active: boolean; archived_at: string | null };

const preparationPosteCodes = {
  ASSEMBLAGE: ['ASSEMBLAGE'],
  MONTAGE: ['MONTAGE', 'ASSEMBLAGE'],
};
export type ManualPreparationPosteType = 'AUTRE' | 'EMBALLAGE' | keyof typeof preparationPosteCodes;
export const MANUAL_PREPARATION_POSTE_TYPES = ['AUTRE','EMBALLAGE', ...Object.keys(preparationPosteCodes)];

export function isWorkstationType(type: string | null | undefined): type is WorkstationType {
  return WORKSTATION_TYPES.includes(type as WorkstationType);
}

export function isManualPreparationPosteType(type: string | null | undefined): type is ManualPreparationPosteType {
  return type != null && MANUAL_PREPARATION_POSTE_TYPES.includes(type);
}

export function listManualPreparationPostes(type: ManualPreparationPosteType, defaults: WorkstationDefaults, postes: readonly Workstation[]) {
  const standalone = postes.filter(poste => poste.is_active && !poste.archived_at && !poste.machine_id);
  if (type === 'AUTRE' || type === 'EMBALLAGE') return standalone;
  const defaultId = type === 'MONTAGE' ? defaults.postes.ASSEMBLAGE : defaults.postes[type];
  return standalone.filter(poste => poste.id === defaultId || preparationPosteCodes[type].includes(poste.code.trim().toUpperCase()));
}

/** Explicit settings win. Canonical codes retain compatibility with existing ERP setups. */
export function resolveDefaultPoste(type: WorkstationType, defaults: WorkstationDefaults, postes: readonly Workstation[]): Workstation | null {
  const selected = defaults.postes[type];
  if (selected !== undefined) return postes.find(poste => poste.id === selected && poste.is_active && !poste.archived_at && !poste.machine_id) ?? null;
  const candidates = postes.filter(poste => poste.code.trim().toUpperCase() === type && poste.is_active && !poste.archived_at && !poste.machine_id);
  if (candidates.length === 1) return candidates[0];
  return type === "MONTAGE" && candidates.length === 0 ? resolveDefaultPoste("ASSEMBLAGE", defaults, postes) : null;
}
