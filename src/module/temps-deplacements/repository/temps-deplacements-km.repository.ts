import pool from "../../../config/database";
import type { DbQueryer } from "./temps-deplacements.repository";

// T6 — kilomètres. Statuts : DRAFT → SUBMITTED → VALIDATED | REJECTED.
export type HrKmType = "MISSION" | "CLIENT" | "FOURNISSEUR" | "LIVRAISON" | "AUTRE";
export type HrKmStatus = "DRAFT" | "SUBMITTED" | "VALIDATED" | "REJECTED";

export interface KmEntry {
  id: string;
  employee_id: string;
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
  status: HrKmStatus;
  created_at: string;
  validated_by: number | null;
  validated_at: string | null;
  rate_version_id: string | null;
  cost_amount: number | null;
  cost_currency: string | null;
}
export type KmEntryWithEmployee = KmEntry & { matricule: string; is_own: boolean };

export interface KmEntryInput {
  request_id?: string;
  employee_id: string;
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
  status: HrKmStatus;
}

const KM_COLS = `id::text, employee_id::text, date::text, type::text, vehicle_id::text,
  start_location, end_location, start_odometer, end_odometer, distance_km,
  affaire_id, client_id, fournisseur_id, status::text, created_at::text, validated_by, validated_at::text,
  rate_version_id::text, cost_amount, cost_currency`;

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function mapKm(r: Record<string, unknown>): KmEntry {
  return {
    id: String(r.id),
    employee_id: String(r.employee_id),
    date: String(r.date),
    type: r.type as HrKmType,
    vehicle_id: (r.vehicle_id as string | null) ?? null,
    start_location: (r.start_location as string | null) ?? null,
    end_location: (r.end_location as string | null) ?? null,
    start_odometer: num(r.start_odometer),
    end_odometer: num(r.end_odometer),
    distance_km: num(r.distance_km) ?? 0,
    affaire_id: num(r.affaire_id),
    client_id: num(r.client_id),
    fournisseur_id: num(r.fournisseur_id),
    status: r.status as HrKmStatus,
    created_at: String(r.created_at),
    validated_by: num(r.validated_by),
    validated_at: (r.validated_at as string | null) ?? null,
    rate_version_id: (r.rate_version_id as string | null) ?? null,
    cost_amount: num(r.cost_amount),
    cost_currency: r.cost_currency == null ? null : String(r.cost_currency).trim(),
  };
}

export async function repoCheckVehicle(q: DbQueryer, vehicle: string): Promise<boolean> {
  const result = await q.query("SELECT id FROM public.hr_vehicles WHERE id=$1::uuid AND active FOR SHARE", [vehicle]);
  return result.rows.length === 1;
}

// A fresh UUID can be supplied by the editor so the existing primary key
// makes a lost response replayable without storing another copy of HR data.
export async function repoCreateKmEntry(q: DbQueryer, i: KmEntryInput): Promise<KmEntry | null> {
  const res = await q.query(
    `INSERT INTO public.hr_kilometer_entries
       (employee_id, date, type, vehicle_id, start_location, end_location, start_odometer, end_odometer,
        distance_km, affaire_id, client_id, fournisseur_id, status, id)
     VALUES ($1::uuid,$2::date,$3::hr_km_type,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::hr_km_status,COALESCE($14::uuid,gen_random_uuid()))
     ON CONFLICT (id) DO NOTHING
     RETURNING ${KM_COLS}`,
    [i.employee_id, i.date, i.type, i.vehicle_id, i.start_location, i.end_location, i.start_odometer, i.end_odometer,
     i.distance_km, i.affaire_id, i.client_id, i.fournisseur_id, i.status, i.request_id ?? null]
  );
  return res.rows[0] ? mapKm(res.rows[0]) : null;
}

export async function repoGetKmEntryById(id: string, q: DbQueryer = pool): Promise<KmEntry | null> {
  const res = await q.query(`SELECT ${KM_COLS} FROM public.hr_kilometer_entries WHERE id = $1::uuid LIMIT 1`, [id]);
  return res.rows[0] ? mapKm(res.rows[0]) : null;
}

export async function repoListKmForEmployee(
  employeeId: string,
  filters: { from?: string; to?: string; status?: HrKmStatus },
  q: DbQueryer = pool
): Promise<KmEntry[]> {
  const where: string[] = ["employee_id = $1::uuid"];
  const vals: unknown[] = [employeeId];
  if (filters.from) { vals.push(filters.from); where.push(`date >= $${vals.length}::date`); }
  if (filters.to) { vals.push(filters.to); where.push(`date <= $${vals.length}::date`); }
  if (filters.status) { vals.push(filters.status); where.push(`status = $${vals.length}::hr_km_status`); }
  const res = await q.query(`SELECT ${KM_COLS} FROM public.hr_kilometer_entries WHERE ${where.join(" AND ")} ORDER BY date DESC, created_at DESC, id LIMIT 500`, vals);
  return res.rows.map(mapKm);
}

// DRAFT → SUBMITTED (par le salarié). Ne modifie que si DRAFT.
export async function repoSubmitKmEntry(q: DbQueryer, id: string, employee: string, vehicle: string): Promise<KmEntry | null> {
  const res = await q.query(
    `UPDATE public.hr_kilometer_entries SET status='SUBMITTED'::hr_km_status, vehicle_id=$3::uuid
      WHERE id=$1::uuid AND employee_id=$2::uuid AND status='DRAFT'::hr_km_status
        AND (vehicle_id IS NULL OR vehicle_id=$3::uuid)
      RETURNING ${KM_COLS}`,
    [id, employee, vehicle]
  );
  return res.rows[0] ? mapKm(res.rows[0]) : null;
}

// SUBMITTED → VALIDATED | REJECTED (par le responsable). Ne modifie que si SUBMITTED.
export async function repoDecideKmEntry(
  q: DbQueryer,
  id: string,
  status: "VALIDATED" | "REJECTED",
  validatedBy: number,
  rate: { id: string; currency: string } | null,
  reviewed: Pick<KmEntry, "employee_id" | "vehicle_id" | "date" | "distance_km">,
): Promise<KmEntry | null> {
  const res = await q.query(
    `UPDATE public.hr_kilometer_entries k
        SET status=$2::hr_km_status, validated_by=$3, validated_at=now(),
            rate_version_id=CASE WHEN $2='VALIDATED' THEN $4::uuid ELSE NULL END,
            cost_amount=CASE WHEN $2='VALIDATED' THEN round(k.distance_km*(
              SELECT r.rate_per_km FROM public.hr_kilometer_rate_versions r WHERE r.id=$4::uuid
            ),6) ELSE NULL END,
            cost_currency=CASE WHEN $2='VALIDATED' THEN $5 ELSE NULL END
      WHERE k.id=$1::uuid AND k.status='SUBMITTED'::hr_km_status
        AND k.employee_id=$6::uuid AND k.vehicle_id IS NOT DISTINCT FROM $7::uuid
        AND k.date=$8::date AND k.distance_km=$9::numeric
        AND EXISTS (SELECT 1 FROM public.hr_employees e WHERE e.id=k.employee_id AND e.user_id IS DISTINCT FROM $3::int)
      RETURNING ${KM_COLS}`,
    [id, status, validatedBy, rate?.id ?? null, rate?.currency ?? null,
      reviewed.employee_id, reviewed.vehicle_id, reviewed.date, reviewed.distance_km]
  );
  return res.rows[0] ? mapKm(res.rows[0]) : null;
}

export async function repoListTeamKmEntries(
  filters: { managerUserId: number; isPrivileged: boolean; status?: HrKmStatus },
  q: DbQueryer = pool
): Promise<KmEntryWithEmployee[]> {
  const where: string[] = ["($1::boolean OR e.manager_user_id = $2::int)"];
  const vals: unknown[] = [filters.isPrivileged, filters.managerUserId];
  if (filters.status) { vals.push(filters.status); where.push(`k.status = $${vals.length}::hr_km_status`); }
  const res = await q.query(
    `SELECT ${KM_COLS.split(/,\s*/).map((c) => "k." + c).join(", ")}, e.matricule, (e.user_id IS NOT DISTINCT FROM $2::int) AS is_own
       FROM public.hr_kilometer_entries k
       JOIN public.hr_employees e ON e.id = k.employee_id
      WHERE ${where.join(" AND ")}
      ORDER BY k.date DESC, k.created_at DESC, k.id LIMIT 500`,
    vals
  );
  return res.rows.map((r) => ({ ...mapKm(r), matricule: String(r.matricule), is_own: r.is_own === true }));
}

// -------------------------------------------------------------- Véhicules
export async function repoListVehicles(q: DbQueryer = pool) {
  const res = await q.query(`SELECT id::text, label, plate, owner_type::text, active FROM public.hr_vehicles WHERE active ORDER BY label ASC LIMIT 500`);
  return res.rows;
}
export async function repoCreateVehicle(q: DbQueryer, i: { label: string; plate: string | null; owner_type: "COMPANY" | "PERSONAL" }) {
  const res = await q.query(
    `INSERT INTO public.hr_vehicles (label, plate, owner_type) VALUES ($1,$2,$3::hr_vehicle_owner)
     RETURNING id::text, label, plate, owner_type::text, active`,
    [i.label, i.plate, i.owner_type]
  );
  return res.rows[0];
}
