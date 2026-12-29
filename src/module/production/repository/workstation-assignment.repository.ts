import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { WORKSTATION_SETTING, WORKSTATION_TYPES, WORKSTATION_LABELS, resolveDefaultPoste } from "../domain/workstation-defaults";
import type { WorkstationAssignment } from "../validators/production.validators";
import { readWorkstationDefaults } from "./workstation-defaults.repository";

/** Only the routing information. Do not expose programmer accounts, rates or the onboarding configuration. */
export async function listWorkstationRoutes() {
  const { defaults, postes, expected_updated_at } = await readWorkstationDefaults();
  const routes=WORKSTATION_TYPES.map(type=>{
    const station=resolveDefaultPoste(type,defaults,postes);
    return {
      type, label:WORKSTATION_LABELS[type],
      poste:station ? {id:station.id,code:station.code,label:station.label} : null,
    };
  });
  return {expected_updated_at,routes};
}

/** Same lock order as the settings page. Read BEFORE changing the code or
 * inserting a new poste, since unconfigured categories can match by code. */
export async function lockWorkstationRoute(tx: PoolClient, request?: WorkstationAssignment) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[WORKSTATION_SETTING]);
  if (!request) return null;
  const {defaults,postes,expected_updated_at}=await readWorkstationDefaults(tx);
  const old=resolveDefaultPoste(request.type,defaults,postes);
  if (expected_updated_at!==request.expected_updated_at || (old?.id??null)!==request.expected_poste_id) {
    throw new HttpError(409,"WORKSTATION_CONFIGURATION_CHANGED","Le poste habituel a changé. Actualisez les postes puis vérifiez votre choix.");
  }
  return {type:request.type,previous:old?.id??null,defaults};
}

export async function applyWorkstationRoute(
  tx: PoolClient, choice: Awaited<ReturnType<typeof lockWorkstationRoute>>,
  row:{id:string;is_active:boolean;machine_id:string|null;archived_at:string|null}, actor:number,
) {
  if (!choice) return {};
  if (!row.is_active || row.machine_id || row.archived_at) {
    throw new HttpError(422,"WORKSTATION_INVALID","Choisissez un poste autonome actif pour ce type d’opération.");
  }
  const {type,previous,defaults}=choice;
  const settings={...defaults,postes:{...defaults.postes,[type]:row.id}};
  await tx.query(`INSERT INTO public.erp_settings(key,value_json,created_by,updated_by)
    VALUES($1,$2::jsonb,$3,$3) ON CONFLICT(key) DO UPDATE SET value_json=EXCLUDED.value_json,
      updated_at=clock_timestamp(),updated_by=EXCLUDED.updated_by`,[WORKSTATION_SETTING,JSON.stringify(settings),actor]);
  await tx.query("UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton");
  // Attach both references to the poste's audit entry in the same transaction.
  return {workstation_type:type,previous_default_poste_id:previous,default_poste_id:row.id};
}
