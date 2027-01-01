import { dayBenefits } from "../domain/workday-benefits";
import { repoDefaults } from "../repository/workday-benefits.repository";
import { repoFindActivePeriodClosure } from "../repository/temps-deplacements-operations.repository";
import crypto from "node:crypto";
import { HttpError } from "../../../utils/httpError";
import * as repo from "../repository/temps-deplacements.repository";
import type { AuditContext } from "../repository/temps-deplacements.repository";
import { repoGetEffectiveRuleSet, repoReadClosedWeek, repoUpsertTimesheetWeek } from "../repository/temps-deplacements-rules.repository";
import { effectiveDailyWorked, targetForPeriod, weeklyAggregate } from "./temps-deplacements-rules";
import { assertPeriodOpen } from "../domain/temps-deplacements-policy";
import { repoDayReview } from "../repository/temps-deplacements-corrections.repository";
import { closedRanges, rangeTotals, snapshotMatches } from "../domain/day-correction";
import { parisClockChange } from "../domain/day-clock";
import { repoSumApprovedAbsenceMinutes } from "../repository/temps-deplacements-operations.repository";
import type {
  CreateTimeEventInput,
  CreateTimeEventResult,
  HrDailyTimesheet,
  HrEmployeeLite,
  HrEventType,
  HrTimeAnomaly,
  HrTimeEvent,
  HrWeeklyTimesheet,
} from "../types/temps-deplacements.types";

type CreateTimeEventRequestInput = Omit<CreateTimeEventInput, "event_type"> & {
  event_type: HrEventType | "AUTO";
  observed?: { date: string; last_event_id: string | null };
};

// Seuils d'anomalie = défauts MVP (déplaçables dans hr_time_rule_sets en T5).
// L'attendu contractuel (35h/39h) vient DÉJÀ de la base (repoGetDailyTargetMinutes) — jamais en dur.
const DOUBLE_BADGE_WINDOW_MS = 90_000;
const TOO_LONG_DAY_MINUTES = 12 * 60;
const LONG_DAY_MINUTES = 6 * 60;
const MIN_BREAK_MINUTES = 20;
const TZ = "Europe/Paris";

export function hashBadgeUid(uid: string): string {
  const canonicalUid = uid.trim().replace(/[\s:-]+/g, "").toUpperCase();
  return crypto.createHash("sha256").update(canonicalUid).digest("hex");
}
export function hashDeviceToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function parisDay(iso: string | number | Date): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ }); // en-CA => YYYY-MM-DD
}
export function todayParis(): string {
  return parisDay(Date.now());
}
function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// -------------------------------------------------------------- Résolution employé
export async function resolveEmployeeFromUser(userId: number): Promise<HrEmployeeLite> {
  const emp = await repo.repoGetEmployeeByUserId(userId);
  if (!emp) throw new HttpError(404, "HR_EMPLOYEE_NOT_FOUND", "Aucun employé n'est lié à ce compte.");
  if (emp.status !== "ACTIVE") throw new HttpError(403, "HR_EMPLOYEE_INACTIVE", "Employé inactif.");
  return emp;
}

export async function resolveEmployeeFromBadge(badgeUid: string): Promise<HrEmployeeLite> {
  const found = await repo.repoFindBadge(hashBadgeUid(badgeUid));
  if (!found) throw new HttpError(404, "HR_BADGE_UNKNOWN", "Badge inconnu.");
  if (!found.active) throw new HttpError(403, "HR_BADGE_REVOKED", "Badge révoqué.");
  if (found.employee.status !== "ACTIVE") throw new HttpError(403, "HR_EMPLOYEE_INACTIVE", "Employé inactif.");
  return found.employee;
}

// -------------------------------------------------------------- Création d'événement (append-only)
export function resolveAutomaticEventType(last: HrTimeEvent | null, eventTime: string | number | Date): "IN" | "OUT" {
  if (!last || parisDay(last.event_time) !== parisDay(eventTime)) return "IN";
  return last.event_type === "IN" ? "OUT" : "IN";
}

const punchTypes: ReadonlySet<HrEventType> = new Set(["IN", "BREAK_START", "BREAK_END", "OUT"]);

export function checkWebPunch(
  observed: NonNullable<CreateTimeEventRequestInput["observed"]>, date: string,
  action: CreateTimeEventRequestInput["event_type"], events: HrTimeEvent[],
): HrTimeEvent | null {
  const relevant = events.filter(event => punchTypes.has(event.event_type));
  const last = relevant[relevant.length - 1];
  if (date !== observed.date) {
    throw new HttpError(409, "HR_DAY_CHANGED", "La journée a changé. Actualisez le pointage.");
  }
  if ((last?.id ?? null) !== observed.last_event_id) {
    // Réponse perdue ou double appui sur deux écrans. Ne rejouer que le geste qui suit exactement la vue lue.
    const previous = relevant[relevant.length - 2];
    if (last?.event_type === action && (previous?.id ?? null) === observed.last_event_id) return last;
    throw new HttpError(409, "HR_CLOCK_CHANGED", "Un autre pointage a été enregistré. Vérifiez le dernier passage.");
  }
  const allowed = !last || last.event_type === "OUT" ? action === "IN"
    : last.event_type === "BREAK_START" ? action === "BREAK_END"
    : action === "OUT" || action === "BREAK_START";
  if (!allowed) throw new HttpError(409, "HR_CLOCK_STATE", "Cette action ne correspond plus au dernier passage. Actualisez le pointage.");
  return null;
}

export async function createTimeEvent(input: CreateTimeEventRequestInput, audit: AuditContext): Promise<CreateTimeEventResult> {
  const eventDate = parisDay(input.event_time ?? Date.now());
  const repairedDates = new Set<string>();
  await assertPeriodOpen(input.employee_id, eventDate);
  const result = await repo.withTransaction(async (client) => {
    const evtTimeMs = input.event_time ? new Date(input.event_time).getTime() : Date.now();

    // Un retry réseau avec la même clé renvoie strictement le premier événement.
    if (input.idempotency_key) {
      const existing = await repo.repoFindEventByIdempotencyKey(input.idempotency_key, client);
      if (existing && existing.employee_id !== input.employee_id) {
        throw new HttpError(409, "HR_EVENT_KEY_CONFLICT", "Ce passage ne peut pas être repris. Relisez le dernier pointage.");
      }
      if (existing) return { event: existing, deduplicated: true, double_badge: false };
    }

    await repo.repoLockEmployeeTimeEvents(input.employee_id, client);
    if (input.source === "WEB" && input.observed) {
      if (todayParis() !== eventDate) throw new HttpError(409, "HR_DAY_CHANGED", "La journée a changé. Actualisez le pointage.");
      const events = await repo.repoListEventsForDay(input.employee_id, eventDate, client);
      const replay = checkWebPunch(input.observed, eventDate, input.event_type, events);
      if (replay) return { event: replay, deduplicated: true, double_badge: false };
    }

    // Another terminal may have committed this same request while we waited.
    if (input.idempotency_key) {
      const existing = await repo.repoFindEventByIdempotencyKey(input.idempotency_key, client);
      if (existing && existing.employee_id !== input.employee_id) {
        throw new HttpError(409, "HR_EVENT_KEY_CONFLICT", "Ce passage ne peut pas être repris. Relisez le dernier pointage.");
      }
      if (existing) return { event: existing, deduplicated: true, double_badge: false };
    }

    // Une nouvelle lecture physique génère une nouvelle clé : elle doit tout de même être bloquée.
    const last = input.event_type === "AUTO"
      ? await repo.repoGetLastAttendanceEvent(input.employee_id, client)
      : await repo.repoGetLastEvent(input.employee_id, client);
    if (last && (input.event_type === "AUTO" || last.event_type === input.event_type)) {
      const delta = Math.abs(evtTimeMs - new Date(last.event_time).getTime());
      if (delta < DOUBLE_BADGE_WINDOW_MS) {
        await repo.repoInsertAnomaly(client, {
          employee_id: input.employee_id,
          date: parisDay(last.event_time),
          anomaly_type: "DOUBLE_BADGE",
          severity: "WARNING",
          message: `Double badge ${input.event_type === "AUTO" ? last.event_type : input.event_type} rapproché ignoré`,
        });
        await repo.insertAuditLog(client, audit, {
          action: input.source === "BADGE" ? "temps-deplacements.event.double_badge_badge" : "temps-deplacements.event.double_badge_web",
          entity_type: "hr_time_events",
          entity_id: last.id,
          details: { event_type: last.event_type, requested_event_type: input.event_type, source: input.source },
        });
        return { event: last, deduplicated: true, double_badge: true };
      }
    }

    let eventType = input.event_type === "AUTO"
      ? resolveAutomaticEventType(last, input.event_time ?? Date.now())
      : input.event_type;

    // Repair only in response to a real badge, never in a nightly batch. Keep
    // inferred events append-only, separately identified and fully audited.
    if (input.source === "BADGE" && ["AUTO", "IN", "OUT"].includes(input.event_type)) {
      const attendance = input.event_type === "AUTO" ? last : await repo.repoGetLastAttendanceEvent(input.employee_id, client);
      const currentSchedule = await repo.repoGetAttendanceSchedule(input.employee_id, eventDate, client);
      if (!currentSchedule) throw new HttpError(422, "HR_SCHEDULE_REQUIRED", "Renseignez obligatoirement les horaires d’arrivée et de départ du salarié pour ce jour avant de badger.");
      const repair = async (type: "IN" | "OUT", time: string, date: string) => {
        try {
          await assertPeriodOpen(input.employee_id, date);
        } catch (error) {
          if (!(error instanceof HttpError) || error.code !== "HR_PERIOD_CLOSED") throw error;
          await repo.insertAuditLog(client, audit, {
            action: "temps-deplacements.event.repair_period_closed", entity_type: "hr_time_events",
            entity_id: attendance?.id ?? input.employee_id, details: { date, event_type: type },
          });
          return;
        }
        const inserted = await repo.repoInsertTimeEvent(client, {
          employee_id: input.employee_id, event_type: type, event_time: time, source: "ADMIN",
          idempotency_key: `badge-repair:${input.employee_id}:${date}:${type}`,
          raw_payload: { automatic_correction: true, reason: type === "IN" ? "MISSING_IN" : "MISSING_OUT", trigger: "NEXT_BADGE", schedule_date: date },
        });
        await repo.insertAuditLog(client, audit, {
          action: "temps-deplacements.event.automatic_correction", entity_type: "hr_time_events",
          entity_id: inserted.event.id, details: { date, event_type: type, event_time: time, trigger: "NEXT_BADGE", deduplicated: inserted.deduplicated },
        });
        repairedDates.add(date);
      };
      if (attendance?.event_type === "IN" && parisDay(attendance.event_time) < eventDate) {
        const date = parisDay(attendance.event_time);
        const schedule = await repo.repoGetAttendanceSchedule(input.employee_id, date, client);
        if (!schedule) throw new HttpError(422, "HR_SCHEDULE_REQUIRED", "Renseignez les horaires du dernier jour badgé pour rectifier la sortie oubliée.");
        if (schedule && new Date(schedule.end_at).getTime() > new Date(attendance.event_time).getTime()
          && new Date(schedule.end_at).getTime() < evtTimeMs) {
          await repair("OUT", schedule.end_at, date);
        }
      }
      if (!attendance || parisDay(attendance.event_time) < eventDate) {
        const schedule = currentSchedule;
        if (schedule) {
          const start = new Date(schedule.start_at).getTime();
          const end = new Date(schedule.end_at).getTime();
          // A first scan closer to the scheduled departure is an evening scan.
          if (evtTimeMs > start && (input.event_type === "OUT" || (input.event_type === "AUTO" && evtTimeMs >= (start + end) / 2))) {
            await repair("IN", schedule.start_at, eventDate);
            eventType = "OUT";
          }
        }
      }
    }
    const resolvedInput: CreateTimeEventInput = { ...input, event_type: eventType };
    const inserted = await repo.repoInsertTimeEvent(client, resolvedInput);
    await repo.insertAuditLog(client, audit, {
      action: input.source === "BADGE" ? "temps-deplacements.event.create_badge" : "temps-deplacements.event.create_web",
      entity_type: "hr_time_events",
      entity_id: inserted.event.id,
      // JAMAIS de badge_uid/token/payload sensible dans l'audit.
      details: {
        event_type: eventType,
        requested_event_type: input.event_type,
        source: input.source,
        deduplicated: inserted.deduplicated,
      },
    });
    return { event: inserted.event, deduplicated: inserted.deduplicated, double_badge: false };
  });

  // Recalcul du jour (best-effort ; ne doit jamais faire échouer l'enregistrement de l'événement).
  if (!result.deduplicated) repairedDates.add(parisDay(result.event.event_time));
  for (const date of repairedDates) try {
    await computeDailyTimesheet(input.employee_id, date);
  } catch (error) {
    console.error(JSON.stringify({
      type: "hr_timesheet_recompute_failed",
      employeeId: input.employee_id,
      date,
      eventId: result.event.id,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  return result;
}

// -------------------------------------------------------------- Détection d'anomalies (pure)
export function detectTimeAnomalies(
  events: HrTimeEvent[],
  ctx: { openBreak: boolean; workedMinutes: number; totalBreak: number; isPastDay: boolean }
): Array<{ anomaly_type: HrTimeAnomaly["anomaly_type"]; severity: HrTimeAnomaly["severity"]; message: string }> {
  const out: Array<{ anomaly_type: HrTimeAnomaly["anomaly_type"]; severity: HrTimeAnomaly["severity"]; message: string }> = [];
  let present = false;
  let missingIn = false;
  let missingOut = false;
  for (const event of events) {
    if (event.event_type === "IN") {
      if (present) missingOut = true;
      present = true;
    } else if (event.event_type === "OUT") {
      if (!present) missingIn = true;
      present = false;
    }
  }
  if (missingIn) out.push({ anomaly_type: "MISSING_IN", severity: "WARNING", message: "Sortie sans entrée" });
  if (missingOut || (ctx.isPastDay && present)) out.push({ anomaly_type: "MISSING_OUT", severity: "WARNING", message: "Entrée sans sortie" });
  if (ctx.isPastDay && ctx.openBreak) out.push({ anomaly_type: "MISSING_BREAK_END", severity: "WARNING", message: "Pause non terminée" });
  if (ctx.workedMinutes > TOO_LONG_DAY_MINUTES) out.push({ anomaly_type: "TOO_LONG_DAY", severity: "WARNING", message: "Journée trop longue" });
  if (ctx.workedMinutes >= LONG_DAY_MINUTES && ctx.totalBreak > 0 && ctx.totalBreak < MIN_BREAK_MINUTES) {
    out.push({ anomaly_type: "TOO_SHORT_BREAK", severity: "INFO", message: "Pause trop courte" });
  }
  return out;
}

// Résumé PUR d'une journée à partir des événements bruts triés (testable sans DB).
export function summarizeDay(events: HrTimeEvent[]): {
  firstIn: string | null;
  lastOut: string | null;
  breakMinutes: number;
  workedMinutes: number;
  openBreak: boolean;
} {
  let firstIn: string | null = null;
  let lastOut: string | null = null;
  let entry: number | null = null;
  let breakStart: number | null = null;
  let shiftBreak = 0;
  let closedBreak = 0;
  let worked = 0;
  let unfinishedBreak = false;
  for (const event of events) {
    const time = Date.parse(event.event_time);
    switch (event.event_type) {
      case "IN":
        firstIn ??= event.event_time;
        if (breakStart !== null) unfinishedBreak = true;
        entry = time;
        shiftBreak = 0;
        breakStart = null;
        break;
      case "BREAK_START":
        if (entry !== null) breakStart ??= time;
        break;
      case "BREAK_END":
        if (breakStart !== null) {
          shiftBreak += Math.max(0, time - breakStart);
          breakStart = null;
        }
        break;
      case "OUT":
        lastOut = event.event_time;
        if (entry !== null) {
          worked += Math.max(0, time - entry - shiftBreak);
          closedBreak += shiftBreak;
        }
        if (breakStart !== null) unfinishedBreak = true;
        entry = null;
        breakStart = null;
        shiftBreak = 0;
        break;
    }
  }
  // Arrondir une seule fois après addition des plages fermées.
  return {
    firstIn, lastOut,
    breakMinutes: Math.round((closedBreak + shiftBreak) / 60_000),
    workedMinutes: Math.round(worked / 60_000),
    openBreak: unfinishedBreak || breakStart !== null,
  };
}

// -------------------------------------------------------------- Relevé journalier
export async function computeDailyTimesheet(employeeId: string, date: string, includePunches = false): Promise<HrDailyTimesheet> {
  return repo.withTransaction(client => refreshDailyTimesheet(client, employeeId, date, includePunches));
}

export async function refreshDailyTimesheet(
  client: repo.DbQueryer, employeeId: string, date: string, includePunches = false,
): Promise<HrDailyTimesheet> {
  await repo.repoLockEmployeeTimeEvents(employeeId, client);
  const review = await repoDayReview(client, employeeId, date);
  const events = await repo.repoListEventsForDay(employeeId, date, client);
  const raw = summarizeDay(events);
  const { firstIn, lastOut } = raw;
  const approved = review?.approved?.daily.proposal;
  const evidence = review?.approved?.daily;
  // Conserver les minutes validées. Les anciennes corrections n’enregistraient pas la pause.
  const periods = approved && evidence && snapshotMatches(approved, events)
    ? { work: evidence.minutes, pause: evidence.pause_minutes ?? rangeTotals(approved.ranges).pause }
    : null;
  const totalBreak = periods?.pause ?? raw.breakMinutes;
  const workedRaw = periods?.work ?? raw.workedMinutes;

  // Règles effectives (contrat couvrant la date + rule_set éventuel) · jamais 35/39 en dur.
  const ruleSet = await repoGetEffectiveRuleSet(employeeId, date, client);
  const expected = review?.saved?.expected_minutes ?? ruleSet?.daily_target_minutes ?? 0;
  // Pause minimale imposée + arrondi selon la règle (sinon temps brut).
  const workedMinutes = review?.saved?.worked_minutes ?? (ruleSet ? effectiveDailyWorked(workedRaw, totalBreak, ruleSet) : workedRaw);
  const overtime = review?.saved?.overtime_minutes ?? (expected > 0 ? Math.max(0, workedMinutes - expected) : 0);
  const approvedAbsence = await repoSumApprovedAbsenceMinutes(employeeId, date, date, client);
  const absenceMinutes = Math.min(expected, approvedAbsence);
  const isPastDay = date < todayParis();
  const missing = review?.saved?.missing_minutes ??
    (isPastDay && expected > 0 ? Math.max(0, expected - workedMinutes - absenceMinutes) : 0);

  const descriptors = detectTimeAnomalies(periods ? [] : events, {
    openBreak: periods ? false : raw.openBreak, workedMinutes, totalBreak, isPastDay,
  });
  const editable = !review || (review.validation_status === "DRAFT" && !review.week_locked);
  if (editable) await repo.repoRefreshDayAnomalies(client, employeeId, date, descriptors);
  const dayId = editable ? await repo.repoUpsertTimesheetDay(client, {
    employee_id: employeeId, date, expected_minutes: expected, worked_minutes: workedMinutes,
    overtime_minutes: overtime, missing_minutes: missing, anomaly_count: descriptors.length,
  }) : review.day_id;
  const anomalies = await repo.repoListAnomalies(employeeId, { date }, client);
  const status: HrDailyTimesheet["status"] =
    review?.validation_status === "VALIDATED" || review?.validation_status === "EXPORTED" ? "VALIDATED" :
    review?.validation_status === "TO_REVIEW" ? "MANUAL_REVIEW" :
    anomalies.some(a => a.resolved_at === null) ? "ANOMALY" : "OK";
  const benefits = includePunches
    ? review?.recorded ?? dayBenefits(editable ? await repoDefaults(employeeId, date, client) : null,
      workedMinutes, periods ? approved?.choices : undefined, periods && approved ? approved.ranges : closedRanges(events, date))
    : undefined;
  return {
    employee_id: employeeId,
    ...(includePunches ? {
      clock_change: parisClockChange(date),
      benefits, period_closed: !!(await repoFindActivePeriodClosure(employeeId,date,date,client)),
      review: review ? {
        day_id: review.day_id, validation_status: review.validation_status, week_locked: review.week_locked, latest: review.latest, approved: review.approved,
      } : dayId ? { day_id: dayId, validation_status: "DRAFT" } : undefined,
      punches: events.filter(event => punchTypes.has(event.event_type))
        .map(({id, event_time, pressed_at, event_type, source}) => ({id, event_time, pressed_at, event_type, source})),
    } : {}),
    date,
    first_in: firstIn,
    last_out: lastOut,
    break_minutes: totalBreak,
    worked_minutes: workedMinutes,
    expected_minutes: expected,
    overtime_minutes: overtime,
    absence_minutes: absenceMinutes,
    missing_minutes: missing,
    status,
    anomalies,
  };
}

// -------------------------------------------------------------- Relevé hebdomadaire
export function mondayForDate(day: string) {
  return addDays(day, -(new Date(day + "T12:00:00Z").getUTCDay()+6)%7);
}

export async function computeWeeklyTimesheet(employeeId:string, weekStart:string, includePunches=false):Promise<HrWeeklyTimesheet> {
  return repo.withTransaction(tx=>refreshWeeklyTimesheet(tx,employeeId,weekStart,includePunches));
}

export async function refreshWeeklyTimesheet(
  client:repo.DbQueryer, employeeId:string, weekStart:string, includePunches=false,
): Promise<HrWeeklyTimesheet> {
  const days: HrDailyTimesheet[] = [];
  for (let i = 0; i < 7; i++) {
    days.push(await refreshDailyTimesheet(client, employeeId, addDays(weekStart, i), includePunches));
  }
  const worked = days.reduce((s, d) => s + d.worked_minutes, 0);
  const weekEnd = addDays(weekStart, 6);

  // Le contrat applicable peut commencer après le lundi ou changer en cours de semaine.
  const firstWorkedDate = days.find(day => day.expected_minutes > 0)?.date ?? weekStart;
  const ruleSet = await repoGetEffectiveRuleSet(employeeId, firstWorkedDate, client);
  const closed = await repoReadClosedWeek(employeeId, weekStart, client);
  const current = weeklyAggregate(worked, targetForPeriod(ruleSet, days));
  const agg = closed ? { ...current, ...closed } : current;
  const absenceMinutes = closed?.absence_minutes ?? days.reduce((sum, day) => sum + day.absence_minutes, 0);
  const unclassifiedMissingMinutes = days.reduce((sum, day) => sum + day.missing_minutes, 0);

  // Persistance de l'agrégat hebdo (nécessaire à la validation T4 ; DRAFT uniquement).
  if (!closed) await repoUpsertTimesheetWeek(client, {
        employee_id: employeeId,
        week_start: weekStart,
        week_end: weekEnd,
        contract_minutes: agg.contract_minutes,
        worked_minutes: worked,
        overtime_25_minutes: agg.overtime_25_minutes,
        overtime_50_minutes: agg.overtime_50_minutes,
        absence_minutes: absenceMinutes,
  });

  return {
    employee_id: employeeId,
    week_start: weekStart,
    week_end: weekEnd,
    worked_minutes: closed?.worked_minutes ?? worked,
    contract_minutes: agg.contract_minutes,
    overtime_minutes: agg.overtime_25_minutes + agg.overtime_50_minutes,
    overtime_25_minutes: agg.overtime_25_minutes,
    overtime_50_minutes: agg.overtime_50_minutes,
    absence_minutes: absenceMinutes,
    unclassified_missing_minutes: unclassifiedMissingMinutes,
    rule_set_name: agg.rule_set_name,
    days,
  };
}

export async function listMyAnomalies(employeeId: string, filters: { date?: string; from?: string; to?: string }): Promise<HrTimeAnomaly[]> {
  return repo.repoListAnomalies(employeeId, filters);
}
