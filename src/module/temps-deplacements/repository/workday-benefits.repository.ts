import type { z } from "zod";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { dayBenefits, type DayBenefits, type WorkDefaults, type profileSchema, type noteSchema } from "../domain/workday-benefits";
import type { DbQueryer } from "./temps-deplacements.repository";
import { closedRanges } from "../domain/day-correction";

const profileFields = "effective_on::text,travel_mode,meal_vouchers,version::text";

export async function repoDefaults(employeeId:string, day:string, tx:DbQueryer=pool) {
  const {rows} = await tx.query<WorkDefaults>(
    `SELECT ${profileFields} FROM public.hr_work_defaults WHERE employee_id=$1 AND effective_on<=$2::date
       ORDER BY effective_on DESC LIMIT 1`, [employeeId,day]);
  return rows[0] ?? null;
}

export async function repoListDefaults(employeeId:string) {
  const {rows} = await pool.query<WorkDefaults>(
    `SELECT ${profileFields} FROM public.hr_work_defaults WHERE employee_id=$1 ORDER BY effective_on DESC`, [employeeId]);
  return rows;
}

export async function repoSaveDefaults(tx:DbQueryer, employeeId:string, actorId:number, input:z.infer<typeof profileSchema>) {
  const {rows} = await tx.query<WorkDefaults>(
    `INSERT INTO public.hr_work_defaults(employee_id, effective_on, travel_mode, meal_vouchers, changed_by)
     VALUES($1,$2::date,$3,$4,$5)
     ON CONFLICT (employee_id,effective_on) DO UPDATE SET travel_mode=excluded.travel_mode,meal_vouchers=excluded.meal_vouchers,
       changed_at=now(), changed_by=excluded.changed_by, version=gen_random_uuid()
     WHERE hr_work_defaults.version=$6::uuid
     RETURNING ${profileFields}`,
    [employeeId,input.effective_on,input.travel_mode,input.meal_vouchers,actorId,input.expected_version]);
  if (!rows[0]) throw new HttpError(409,"HR_DEFAULTS_CHANGED","Les habitudes ont changé. Relisez la fiche avant de modifier cette date.");
  return rows[0];
}

export async function repoPrivateNote(employeeId:string, actorId:number, day:string) {
  const {rows} = await pool.query<{note:string;version:string}>(
    `SELECT n.note,n.version::text FROM public.hr_private_day_notes n
       JOIN public.hr_employees e ON e.id=n.employee_id AND e.user_id=n.author_id
      WHERE n.employee_id=$1 AND n.author_id=$2 AND n.day_date=$3::date`,[employeeId,actorId,day]);
  return rows[0] ?? {note:"",version:null};
}

export async function repoSavePrivateNote(tx:DbQueryer, employeeId:string, actorId:number, input:z.infer<typeof noteSchema>) {
  const {rows} = await tx.query<{note:string;version:string}>(
    `INSERT INTO public.hr_private_day_notes(employee_id,author_id,day_date,note)
     SELECT id,user_id,$3::date,$4 FROM public.hr_employees WHERE id=$1 AND user_id=$2
     ON CONFLICT (employee_id,author_id,day_date) DO UPDATE SET note=excluded.note,version=gen_random_uuid(),updated_at=now()
     WHERE hr_private_day_notes.version=$5::uuid
     RETURNING note, version::text`,[employeeId,actorId,input.date,input.note,input.expected_version]);
  if (!rows[0]) throw new HttpError(409,"HR_NOTE_CHANGED","Cette note a changé depuis son ouverture. Relisez-la avant d’enregistrer.");
  return rows[0];
}

// The snapshot is taken when a day is approved or validated, never while viewing another person's statement.
export async function repoRecordBenefits(tx:DbQueryer, dayId:string, snapshot:DayBenefits) {
  await tx.query(
    `INSERT INTO public.hr_day_allowances(day_id,snapshot) VALUES($1,$2::jsonb)
     ON CONFLICT (day_id) DO UPDATE SET snapshot=excluded.snapshot, updated_at=now()`, [dayId,JSON.stringify(snapshot)]);
}

export async function repoStatement(employeeId:string, month:string) {
  const {rows} = await pool.query<{
    date:string|null; worked_minutes:number; validation_status:string; allowance:DayBenefits|null;
    punches:Parameters<typeof closedRanges>[0]|null;
    version:string|null; travel_mode:WorkDefaults["travel_mode"]; meal_vouchers:boolean; effective_on:string;
    recorded:number; validated:number; month_validated:number; overtime:number;
  }>(
    `WITH calendar AS (
       SELECT date, worked_minutes, validation_status
         FROM public.hr_timesheet_days
        WHERE employee_id=$1 AND date >= date_trunc('year',$2::date::timestamp)::date
          AND date < $2::date + interval '1 month'
     ), totals AS (
       SELECT COALESCE(sum(worked_minutes),0)::int AS recorded,
              COALESCE(sum(worked_minutes) FILTER (WHERE validation_status IN ('VALIDATED','EXPORTED')),0)::int AS validated,
              COALESCE(sum(worked_minutes) FILTER (WHERE date >= $2::date AND validation_status IN ('VALIDATED','EXPORTED')),0)::int AS month_validated
         FROM calendar
     ), approved_weeks AS (
       -- Même rattachement au lundi que l'export des semaines. Une validation ne vaut pas règlement.
       SELECT COALESCE(sum(overtime_25_minutes + overtime_50_minutes),0)::int AS overtime
         FROM public.hr_timesheet_weeks
        WHERE employee_id=$1 AND week_start >= date_trunc('year',$2::date::timestamp)::date
          AND week_start < $2::date + interval '1 month' AND validation_status IN ('VALIDATED','EXPORTED')
     )
     SELECT totals.*, approved_weeks.overtime, d.date::text,d.worked_minutes,d.validation_status::text,a.snapshot AS allowance, punches.events AS punches,
            cfg.version::text,cfg.travel_mode,cfg.meal_vouchers,cfg.effective_on::text
       FROM totals CROSS JOIN approved_weeks
       LEFT JOIN public.hr_timesheet_days d ON d.employee_id=$1 AND d.date >= $2::date AND d.date < $2::date + interval '1 month'
       LEFT JOIN public.hr_day_allowances a ON a.day_id=d.id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('event_time',t.event_time,'event_type',t.event_type)
                  ORDER BY t.event_time,t.created_at) AS events
           FROM public.hr_time_events t
          WHERE a.day_id IS NULL AND d.validation_status='DRAFT' AND d.worked_minutes>0
            AND t.employee_id=d.employee_id
            AND t.event_time >= (d.date::timestamp AT TIME ZONE 'Europe/Paris')
            AND t.event_time < ((d.date+1)::timestamp AT TIME ZONE 'Europe/Paris')
            AND t.event_type IN ('IN','OUT','BREAK_START','BREAK_END')
       ) punches ON true
       LEFT JOIN LATERAL (
         SELECT * FROM public.hr_work_defaults p WHERE p.employee_id=d.employee_id AND p.effective_on<=d.date
         ORDER BY p.effective_on DESC LIMIT 1
       ) cfg ON true
      ORDER BY d.date`, [employeeId,month+"-01"]);
  const {recorded,validated,month_validated,overtime} = rows[0];
  const days = rows.flatMap(row=>{
    if (!row.date) return [];
    const counted = row.allowance ?? dayBenefits(row.version && row.validation_status==="DRAFT" ? {...row,version:row.version} : null,
      row.worked_minutes, undefined, closedRanges(row.punches ?? [],row.date));
    return [{date:row.date, minutes:row.worked_minutes, trips:counted.trips, tickets:counted.tickets, status:row.validation_status}];
  });
  const sum = (field:"minutes"|"trips"|"tickets") => days.reduce((n,row)=>n+row[field],0);
  return {month, days, minutes:sum("minutes"),trips:sum("trips"),tickets:sum("tickets"),validated_minutes:month_validated,
    year_to_date:{recorded_minutes:recorded,validated_minutes:validated,approved_overtime_minutes:overtime}};
}

export async function repoRecordDayDecision(tx:DbQueryer, adjustmentId:string, dayId:string, reply:string|null, reopen:boolean) {
  const day = (await tx.query<{employee_id:string;date:string;validation_status:string}>(
    "SELECT * FROM public.hr_timesheet_days WHERE id=$1 FOR UPDATE",[dayId])).rows[0];
  if (!day) throw new HttpError(404,"HR_TIMESHEET_NOT_FOUND","Journée introuvable.");
  const week = reopen ? (await tx.query<{id:string}>(
    "SELECT * FROM public.hr_timesheet_weeks WHERE employee_id=$1 AND $2::date BETWEEN week_start AND week_end FOR UPDATE",
    [day.employee_id,day.date])).rows[0] : null;
  await tx.query(`INSERT INTO public.hr_day_decisions(adjustment_id,reply,prior_day,prior_week)
    VALUES($1,$2,$3::jsonb,$4::jsonb)`,[adjustmentId,reply,reopen ? JSON.stringify(day) : null,week ? JSON.stringify(week) : null]);
  if (!reopen) return;
  await tx.query(`UPDATE public.hr_timesheet_days SET validation_status='DRAFT',validated_by=NULL,validated_at=NULL,updated_at=now()
    WHERE id=$1`,[dayId]);
  if (week) await tx.query(`UPDATE public.hr_timesheet_weeks SET validation_status='DRAFT',validated_by=NULL,validated_at=NULL,updated_at=now()
    WHERE id=$1`,[week.id]);
}
