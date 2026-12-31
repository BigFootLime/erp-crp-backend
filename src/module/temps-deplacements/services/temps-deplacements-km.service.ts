import { HttpError } from "../../../utils/httpError";
import {
  repoCheckVehicle,
  repoCreateKmEntry,
  type KmEntryInput,
  repoCreateVehicle,
  repoDecideKmEntry,
  repoGetKmEntryById,
  repoListKmForEmployee,
  repoListTeamKmEntries,
  repoListVehicles,
  repoSubmitKmEntry,
  type HrKmStatus,
  type HrKmType,
  type KmEntry,
} from "../repository/temps-deplacements-km.repository";
import { lockKilometerPeriod } from "../repository/kilometer-period-lock";
import { insertAuditLog, repoGetEmployeeById, withTransaction, type AuditContext } from "../repository/temps-deplacements.repository";
import { isHrPrivileged, type Actor } from "./temps-deplacements-corrections.service";
import { resolveEmployeeFromUser } from "./temps-deplacements.service";
import { assertPeriodOpen } from "../domain/temps-deplacements-policy";
import { repoGetEffectiveKilometerRate } from "../repository/temps-deplacements-operations.repository";

async function assertCanManageEmployee(actor: Actor, _employeeId: string): Promise<void> {
  if (isHrPrivileged(actor)) return;
  throw new HttpError(403, "HR_FORBIDDEN", "Hors de votre périmètre de gestion.");
}

// Distance : privilégie l'écart de compteur (odomètre) s'il est fourni, sinon la distance saisie.
export function computeDistanceKm(input: { start_odometer: number | null; end_odometer: number | null; distance_km: number }): number {
  if (input.start_odometer != null && input.end_odometer != null) {
    return Math.max(0, Number((input.end_odometer - input.start_odometer).toFixed(2)));
  }
  return Math.max(0, Number((input.distance_km ?? 0).toFixed(2)));
}

export interface CreateKmInput {
  request_id?: string;
  date: string;
  type: HrKmType;
  vehicle_id: string | null;
  start_location: string | null;
  end_location: string | null;
  start_odometer: number | null;
  end_odometer: number | null;
  distance_km: number;
  affaire_id: number | null;
  client_id: number | null;
  fournisseur_id: number | null;
  submit: boolean;
}

// ANTI-IDOR : l'employé vient de req.user, JAMAIS du corps. Le salarié déclare SES kilomètres.
function sameJourney(entry: KmEntry, input: KmEntryInput) {
  return entry.employee_id === input.employee_id && entry.status === input.status &&
    entry.date === input.date && entry.type === input.type && entry.vehicle_id === input.vehicle_id &&
    entry.start_location === input.start_location && entry.end_location === input.end_location &&
    entry.start_odometer === input.start_odometer && entry.end_odometer === input.end_odometer &&
    entry.distance_km === input.distance_km && entry.affaire_id === input.affaire_id &&
    entry.client_id === input.client_id && entry.fournisseur_id === input.fournisseur_id;
}

function missingVehicle() {
  return new HttpError(422, "HR_KM_VEHICLE_REQUIRED", "Choisissez un véhicule pour envoyer le trajet ou gardez-le en brouillon.");
}

function inactiveVehicle() {
  return new HttpError(422, "HR_KM_VEHICLE_UNAVAILABLE", "Ce véhicule est indisponible. Actualisez la liste et choisissez un véhicule actif.");
}

export async function createMyKmEntry(actor: Actor, input: CreateKmInput, audit: AuditContext): Promise<KmEntry> {
  const emp = await resolveEmployeeFromUser(actor.id);
  const distance = computeDistanceKm(input);
  if (input.submit && !input.vehicle_id) throw missingVehicle();
  return withTransaction(async (client) => {
    await lockKilometerPeriod(client, "journey");
    await assertPeriodOpen(emp.id, input.date, input.date, client);
    if (input.vehicle_id && !await repoCheckVehicle(client, input.vehicle_id)) throw inactiveVehicle();
    const data: KmEntryInput = {
      request_id: input.request_id,
      employee_id: emp.id,
      date: input.date,
      type: input.type,
      vehicle_id: input.vehicle_id,
      start_location: input.start_location,
      end_location: input.end_location,
      start_odometer: input.start_odometer,
      end_odometer: input.end_odometer,
      distance_km: distance,
      affaire_id: input.affaire_id,
      client_id: input.client_id,
      fournisseur_id: input.fournisseur_id,
      status: input.submit ? "SUBMITTED" : "DRAFT",
    };
    const entry = await repoCreateKmEntry(client, data);
    if (!entry) {
      const previous = data.request_id && await repoGetKmEntryById(data.request_id, client);
      if (previous && sameJourney(previous, data)) return previous;
      throw new HttpError(409, "HR_KM_REQUEST_CHANGED", "Impossible de reprendre cet envoi. Vérifiez vos trajets avant de recommencer.");
    }
    await insertAuditLog(client, audit, {
      action: "temps-deplacements.km.create",
      entity_type: "hr_kilometer_entries",
      entity_id: entry.id,
      details: { type: input.type, distance_km: distance, status: entry.status },
    });
    return entry;
  });
}

export async function listMyKmEntries(actor: Actor, filters: { from?: string; to?: string; status?: HrKmStatus }): Promise<KmEntry[]> {
  const emp = await resolveEmployeeFromUser(actor.id);
  return repoListKmForEmployee(emp.id, filters);
}

export async function submitMyKmEntry(actor: Actor, id: string, audit: AuditContext, vehicleId?: string): Promise<KmEntry> {
  const entry = await repoGetKmEntryById(id);
  if (!entry) throw new HttpError(404, "HR_KM_NOT_FOUND", "Déclaration introuvable.");
  const emp = await resolveEmployeeFromUser(actor.id);
  if (entry.employee_id !== emp.id) throw new HttpError(403, "HR_FORBIDDEN", "Vous ne pouvez soumettre que vos déclarations.");
  if (entry.status !== "DRAFT") throw new HttpError(409, "HR_KM_NOT_DRAFT", "Déclaration déjà soumise ou traitée.");
  if (vehicleId && entry.vehicle_id && vehicleId !== entry.vehicle_id) {
    throw new HttpError(409, "HR_KM_VEHICLE_CHANGED", "Le véhicule ne correspond pas au brouillon. Relisez le trajet.");
  }
  const vehicle = entry.vehicle_id ?? vehicleId;
  if (!vehicle) throw missingVehicle();
  return withTransaction(async (client) => {
    await lockKilometerPeriod(client, "journey");
    await assertPeriodOpen(entry.employee_id, entry.date, entry.date, client);
    if (!entry.vehicle_id && !await repoCheckVehicle(client, vehicle)) throw inactiveVehicle();
    const updated = await repoSubmitKmEntry(client, id, emp.id, vehicle);
    if (!updated) throw new HttpError(409, "HR_KM_NOT_DRAFT", "Déclaration déjà soumise ou traitée.");
    await insertAuditLog(client, audit, { action: "temps-deplacements.km.submit", entity_type: "hr_kilometer_entries", entity_id: id, details: { status: "SUBMITTED", vehicle_completed: !entry.vehicle_id } });
    return updated;
  });
}

export async function decideKmEntry(actor: Actor, id: string, decision: "VALIDATED" | "REJECTED", audit: AuditContext): Promise<KmEntry> {
  const entry = await repoGetKmEntryById(id);
  if (!entry) throw new HttpError(404, "HR_KM_NOT_FOUND", "Déclaration introuvable.");
  const employee = await repoGetEmployeeById(entry.employee_id);
  if (employee?.user_id === actor.id) {
    throw new HttpError(403, "HR_SELF_APPROVAL_FORBIDDEN", "Auto-validation de ses propres déplacements interdite.");
  }
  await assertCanManageEmployee(actor, entry.employee_id);
  return withTransaction(async (client) => {
    await lockKilometerPeriod(client, "journey");
    await assertPeriodOpen(entry.employee_id, entry.date, entry.date, client);
    const rate = decision === "VALIDATED" ? await repoGetEffectiveKilometerRate(entry.vehicle_id, entry.date, client) : null;
    if (decision === "VALIDATED" && !rate) {
      throw new HttpError(409, "HR_KM_RATE_MISSING", entry.vehicle_id
        ? "Aucun taux à la date du trajet. Demandez aux RH de vérifier le barème de ce véhicule."
        : "Ce trajet ancien n’a pas de véhicule. Refusez-le et demandez une déclaration complète.");
    }
    const updated = await repoDecideKmEntry(client, id, decision, actor.id, rate ? { id: rate.id, currency: rate.currency } : null, entry);
    if (!updated) throw new HttpError(409, "HR_KM_NOT_SUBMITTED", "Ce trajet a changé ou a déjà été traité. Actualisez la liste.");
    await insertAuditLog(client, audit, {
      action: decision === "VALIDATED" ? "temps-deplacements.km.validate" : "temps-deplacements.km.reject",
      entity_type: "hr_kilometer_entries",
      entity_id: id,
      details: {
        decision,
        rate_version_id: updated.rate_version_id,
        cost_amount: updated.cost_amount,
        cost_currency: updated.cost_currency,
      },
    });
    return updated;
  });
}

export async function listTeamKmEntries(actor: Actor, status?: HrKmStatus) {
  return repoListTeamKmEntries({ managerUserId: actor.id, isPrivileged: isHrPrivileged(actor), status });
}

export async function listVehicles() {
  return repoListVehicles();
}
export async function createVehicle(actor: Actor, input: { label: string; plate: string | null; owner_type: "COMPANY" | "PERSONAL" }, audit: AuditContext) {
  if (!isHrPrivileged(actor)) throw new HttpError(403, "HR_FORBIDDEN", "Gestion des véhicules réservée.");
  return withTransaction(async (client) => {
    const v = await repoCreateVehicle(client, input);
    await insertAuditLog(client, audit, { action: "temps-deplacements.vehicle.create", entity_type: "hr_vehicles", entity_id: v.id, details: { label: input.label } });
    return v;
  });
}
