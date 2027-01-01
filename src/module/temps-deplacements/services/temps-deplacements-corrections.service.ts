import { HttpError } from "../../../utils/httpError";
import { dayBenefits, recordedProfile, type DayBenefits } from "../domain/workday-benefits";
import { repoDefaults, repoRecordBenefits, repoRecordDayDecision } from "../repository/workday-benefits.repository";
import { lockKilometerPeriod } from "../repository/kilometer-period-lock";
import { DAY_FORMAT, closedRanges, rangeTotals, snapshotMatches, type DayEvidence } from "../domain/day-correction";
import { assertPeriodOpen, isHrPrivileged, type HrActor } from "../domain/temps-deplacements-policy";
import {
  repoCreateAdjustment,
  repoDecideAdjustment,
  repoDayReview,
  repoGetAdjustmentById,
  repoGetTimesheetDayById,
  repoGetTimesheetWeekById,
  repoListTeamAdjustments,
  repoListTeamAnomaliesForDate,
  repoListTeamEmployees,
  repoResolveTargetEmployeeId,
  repoSetDayValidation,
  repoSetWeekValidation,
  type HrAdjustment,
  type HrAdjustmentWithEmployee,
  type TimesheetRef,
} from "../repository/temps-deplacements-corrections.repository";
import {
  insertAuditLog,
  repoLockEmployeeTimeEvents,
  repoListEventsForDay,
  repoGetEmployeeById,
  withTransaction,
  type AuditContext,
} from "../repository/temps-deplacements.repository";
import type { CreateAdjustmentBody } from "../validators/temps-deplacements.validators";
import { repoResolveAdjustmentPeriod, repoFindActivePeriodClosure } from "../repository/temps-deplacements-operations.repository";
import { computeDailyTimesheet, refreshDailyTimesheet, refreshWeeklyTimesheet, mondayForDate, summarizeDay, todayParis } from "./temps-deplacements.service";
export type Actor = HrActor;

// Miroir du contrôle de capacité RH déjà résolu par le contrôleur.
export { isHrPrivileged };

// Les actions sur un tiers exigent la capacité RH nominative installée par la
// route; le statut de manager et le titre ne sont pas des autorités sensibles.
async function assertCanManageEmployee(actor: Actor, _employeeId: string): Promise<void> {
  if (isHrPrivileged(actor)) return;
  throw new HttpError(403, "HR_FORBIDDEN", "Hors de votre périmètre de gestion.");
}

// -------------------------------------------------------------- Corrections (tracées, motif obligatoire)
// Les événements originaux restent en lecture seule. La demande contient les
// horaires proposés et une référence à la version réellement lue du pointage.
export async function createAdjustment(
  actor: Actor,
  body: CreateAdjustmentBody,
  audit: AuditContext
): Promise<HrAdjustment> {
  const targetEmployeeId = await repoResolveTargetEmployeeId(body.target_type, body.target_id);
  if (!targetEmployeeId) throw new HttpError(404, "HR_TARGET_NOT_FOUND", "Cible de correction introuvable.");
  const targetPeriod = await repoResolveAdjustmentPeriod(body.target_type, body.target_id);
  if (!targetPeriod) throw new HttpError(404, "HR_TARGET_NOT_FOUND", "Période de correction introuvable.");
  if (!body.daily?.rectify) await assertPeriodOpen(targetPeriod.employee_id, targetPeriod.from, targetPeriod.to);

  const emp = await repoGetEmployeeById(targetEmployeeId);
  const isSelf = emp?.user_id === actor.id;
  if (!isSelf && !isHrPrivileged(actor)) {
    throw new HttpError(403, "HR_FORBIDDEN", "Vous ne pouvez demander une correction que sur vos données.");
  }

  return withTransaction(async (client) => {
    let evidence: DayEvidence | undefined;
    if (body.daily) {
      const proposed = body.daily;
      if (proposed.date !== targetPeriod.from || proposed.date > todayParis()) {
        throw new HttpError(422, "HR_ADJUSTMENT_DATE", "Choisissez une journée déjà commencée sur votre relevé.");
      }
      await lockKilometerPeriod(client,"journey");
      await repoLockEmployeeTimeEvents(targetEmployeeId, client);
      const closed = await repoFindActivePeriodClosure(targetEmployeeId, proposed.date, proposed.date, client);
      if (closed && !proposed.rectify) throw new HttpError(409,"HR_PERIOD_CLOSED","Période clôturée. Proposez une rectification.");
      const review = await repoDayReview(client, targetEmployeeId, proposed.date);
      if (!review || review.day_id !== body.target_id ||
          Boolean(proposed.rectify) !== Boolean(closed || review.validation_status !== "DRAFT" || review.week_locked)) {
        throw new HttpError(409, "HR_DAY_LOCKED", "Le statut a changé. Relisez la journée pour proposer une rectification.");
      }
      if (review.latest?.status === "REQUESTED") {
        if (review.latest.reason === body.reason && JSON.stringify(review.latest.daily.proposal) === JSON.stringify(proposed)) {
          const existing = await repoGetAdjustmentById(review.latest.id, client);
          if (existing?.requested_by === actor.id && existing.status === "REQUESTED") return existing;
        }
        throw new HttpError(409, "HR_ALREADY_PENDING", "Une demande est déjà en attente. Rouvrez la journée pour la consulter.");
      }
      const events = await repoListEventsForDay(targetEmployeeId, proposed.date, client);
      if ((review.latest?.id ?? null) !== proposed.previous_id || !snapshotMatches(proposed, events)) {
        throw new HttpError(409, "HR_DAY_CHANGED", "Les horaires ont changé. Relisez la journée avant de transmettre.");
      }
      const previous = review.approved?.daily;
      const before = previous && snapshotMatches(previous.proposal, events)
        ? { ranges: previous.proposal.ranges, minutes: previous.minutes }
        : { ranges: closedRanges(events, proposed.date), minutes: summarizeDay(events).workedMinutes };
      const defaults = review.recorded ? recordedProfile(review.recorded,proposed.date)
        : await repoDefaults(targetEmployeeId, proposed.date, client);
      if (proposed.choices && (defaults?.version ?? null) !== proposed.choices.profile_version) {
        throw new HttpError(409,"HR_DEFAULTS_CHANGED","Les trajets ou les tickets ont changé. Relisez la journée.");
      }
      const duration = rangeTotals(proposed.ranges, proposed.date);
      const totals = dayBenefits(defaults,duration.work,proposed.choices ?? review.recorded?.choices, proposed.ranges);
      evidence = {
        format: DAY_FORMAT, proposal: proposed, minutes: duration.work, pause_minutes: duration.pause,
        before: before.ranges, before_minutes: before.minutes,
        original_status: review.validation_status, proposed_counts:{trips:totals.trips,tickets:totals.tickets},
      };
    }
    const adj = await repoCreateAdjustment(client, {
      target_type: body.target_type,
      target_id: body.target_id,
      reason: body.reason,
      old_value: evidence ? {ranges:evidence.before, minutes:evidence.before_minutes} : body.old_value ?? null,
      new_value: evidence ?? body.new_value ?? null,
      requested_by: actor.id,
    });
    await insertAuditLog(client, audit, {
      action: "temps-deplacements.adjustment.requested",
      entity_type: "hr_time_adjustments",
      entity_id: adj.id,
      details: { target_type: body.target_type, target_id: body.target_id, reason: body.reason },
    });
    return adj;
  });
}

// Approuve / rejette une demande. INTERDIT : auto-validation (requested_by === actor). RBAC périmètre.
export async function decideAdjustment(
  actor: Actor,
  id: string,
  decision: "APPROVED" | "REJECTED",
  audit: AuditContext, reply?: string,
): Promise<HrAdjustment> {
  const adj = await repoGetAdjustmentById(id);
  if (!adj) throw new HttpError(404, "HR_ADJUSTMENT_NOT_FOUND", "Demande de correction introuvable.");
  if (adj.status !== "REQUESTED") throw new HttpError(409, "HR_ADJUSTMENT_NOT_PENDING", "Demande déjà traitée.");
  if (adj.requested_by === actor.id) {
    throw new HttpError(403, "HR_SELF_APPROVAL_FORBIDDEN", "Auto-validation d'une correction interdite.");
  }
  const targetEmployeeId = await repoResolveTargetEmployeeId(adj.target_type, adj.target_id);
  if (!targetEmployeeId) throw new HttpError(404, "HR_TARGET_NOT_FOUND", "Cible de correction introuvable.");
  const targetPeriod = await repoResolveAdjustmentPeriod(adj.target_type, adj.target_id);
  if (!targetPeriod) throw new HttpError(404, "HR_TARGET_NOT_FOUND", "Période de correction introuvable.");
  if (!adj.daily?.proposal.rectify || decision === "APPROVED") await assertPeriodOpen(targetPeriod.employee_id, targetPeriod.from, targetPeriod.to);
  await assertCanManageEmployee(actor, targetEmployeeId);

  return withTransaction(async (client) => {
    let benefits: DayBenefits | undefined;
    if (adj.daily) {
      await lockKilometerPeriod(client,"journey");
      await repoLockEmployeeTimeEvents(targetEmployeeId, client);
    }
    if (adj.daily && decision === "APPROVED") {
      const proposed = adj.daily.proposal;

      await assertPeriodOpen(targetEmployeeId, proposed.date, proposed.date, client);
      const review = await repoDayReview(client, targetEmployeeId, proposed.date);
      const events = await repoListEventsForDay(targetEmployeeId, proposed.date, client);
      if (review?.latest?.id !== id ||
          (!proposed.rectify && (review.validation_status !== "DRAFT" || review.week_locked)) ||
          review.validation_status !== (adj.daily.original_status ?? "DRAFT") ||
          review.day_id !== adj.target_id || proposed.date !== targetPeriod.from || !snapshotMatches(proposed, events)) {
        throw new HttpError(409, "HR_DAY_CHANGED", "Cette journée a changé. Vérifiez le pointage avant de demander une nouvelle proposition.");
      }
      const defaults = review.recorded ? recordedProfile(review.recorded,proposed.date)
        : await repoDefaults(targetEmployeeId, proposed.date, client);
      if (proposed.choices && (defaults?.version ?? null) !== proposed.choices.profile_version) {
        throw new HttpError(409,"HR_DEFAULTS_CHANGED","Les trajets ou les tickets ont changé. Demandez une nouvelle proposition.");
      }
      benefits = dayBenefits(defaults, adj.daily.minutes, proposed.choices ?? review.recorded?.choices, proposed.ranges);
      const shown = adj.daily.proposed_counts;
      if (shown && (shown.trips !== benefits.trips || shown.tickets !== benefits.tickets)) {
        throw new HttpError(409,"HR_DEFAULTS_CHANGED","Les trajets ou les tickets ont changé depuis la demande. Demandez une nouvelle proposition.");
      }
    }
    const updated = await repoDecideAdjustment(client, id, decision, actor.id);
    if (!updated) throw new HttpError(409, "HR_ADJUSTMENT_NOT_PENDING", "Demande déjà traitée.");
    if (adj.daily) {
      const reopen = decision === "APPROVED" && Boolean(adj.daily.proposal.rectify);
      await repoRecordDayDecision(client,id,adj.target_id,reply ?? null,reopen);
      if (decision === "APPROVED" && benefits) {
        await repoRecordBenefits(client, adj.target_id, benefits);
        await refreshWeeklyTimesheet(client,targetEmployeeId,mondayForDate(targetPeriod.from));
      }
    }
    await insertAuditLog(client, audit, {
      action: decision === "APPROVED" ? "temps-deplacements.adjustment.approved" : "temps-deplacements.adjustment.rejected",
      entity_type: "hr_time_adjustments",
      entity_id: id,
      details: { decision, target_type: adj.target_type, target_id: adj.target_id },
    });
    return updated;
  });
}

export async function listTeamAdjustments(actor: Actor, awaitingValidation=false): Promise<HrAdjustmentWithEmployee[]> {
  return repoListTeamAdjustments({ managerUserId:actor.id, isPrivileged:isHrPrivileged(actor),
    ...(awaitingValidation ? {awaitingValidation:true,status:"APPROVED"} : {}) });
}

// -------------------------------------------------------------- Validation jour / semaine
type ShownTotals = {minutes:number;expected:number;missing:number};
function assertReviewedTotals(shown:ShownTotals | undefined,minutes:number,expected:number,missing:number) {
  if (shown && (shown.minutes!==minutes || shown.expected!==expected || shown.missing!==missing)) {
    throw new HttpError(409,"HR_DAY_CHANGED","Les heures ont changé. Vérifiez le nouveau relevé.");
  }
}

export async function validateTimesheetDay(actor: Actor, dayId: string, audit: AuditContext, expectedAdjustmentId?:string, shown?:ShownTotals): Promise<TimesheetRef> {
  const day = await repoGetTimesheetDayById(dayId);
  if (!day) throw new HttpError(404, "HR_TIMESHEET_NOT_FOUND", "Journée introuvable.");
  const employee = await repoGetEmployeeById(day.employee_id);
  if (employee?.user_id === actor.id) {
    throw new HttpError(403, "HR_SELF_APPROVAL_FORBIDDEN", "Auto-validation de sa propre journée interdite.");
  }
  await assertCanManageEmployee(actor, day.employee_id);
  const targetPeriod = await repoResolveAdjustmentPeriod("DAY", dayId);
  if (!targetPeriod) throw new HttpError(404, "HR_TIMESHEET_NOT_FOUND", "Journée introuvable.");
  await assertPeriodOpen(day.employee_id, targetPeriod.from, targetPeriod.to);
  if (day.validation_status === "VALIDATED" || day.validation_status === "EXPORTED") {
    throw new HttpError(409, "HR_ALREADY_VALIDATED", "Journée déjà validée ou exportée.");
  }
  return withTransaction(async (client) => {
    await lockKilometerPeriod(client,"journey");
    await repoLockEmployeeTimeEvents(day.employee_id,client);
    await assertPeriodOpen(day.employee_id,targetPeriod.from,targetPeriod.to,client);
    const current = await refreshDailyTimesheet(client,day.employee_id,targetPeriod.from,true);
    if (current.review?.latest?.status === "REQUESTED")
      throw new HttpError(409,"HR_ALREADY_PENDING","Traitez la correction de cette journée avant validation.");
    assertReviewedTotals(shown,current.worked_minutes,current.expected_minutes,current.missing_minutes);
    if (shown && current.status==="ANOMALY") throw new HttpError(409,"HR_OPEN_ANOMALY","Traitez les anomalies avant de valider.");
    if (expectedAdjustmentId) {
      const accepted = current.review?.approved;
      if (current.review?.week_locked || accepted?.id !== expectedAdjustmentId ||
          !snapshotMatches(accepted.daily.proposal, await repoListEventsForDay(day.employee_id,targetPeriod.from,client))) {
        throw new HttpError(409,"HR_DAY_CHANGED","Les horaires ont changé. Relisez la journée avant validation.");
      }
    }
    if (current.benefits) await repoRecordBenefits(client,dayId,current.benefits);
    const updated = await repoSetDayValidation(client, dayId, "VALIDATED", actor.id);
    if (!updated) throw new HttpError(409, "HR_ALREADY_VALIDATED", "Journée déjà validée ou exportée.");
    await insertAuditLog(client, audit, {
      action: "temps-deplacements.day.validated",
      entity_type: "hr_timesheet_days",
      entity_id: dayId,
      details: { validation_status: "VALIDATED" },
    });
    return updated;
  });
}

export async function validateTimesheetWeek(actor: Actor, weekId: string, audit: AuditContext, shown?:ShownTotals): Promise<TimesheetRef> {
  const week = await repoGetTimesheetWeekById(weekId);
  if (!week) throw new HttpError(404, "HR_TIMESHEET_NOT_FOUND", "Semaine introuvable.");
  const employee = await repoGetEmployeeById(week.employee_id);
  if (employee?.user_id === actor.id) {
    throw new HttpError(403, "HR_SELF_APPROVAL_FORBIDDEN", "Auto-validation de sa propre semaine interdite.");
  }
  await assertCanManageEmployee(actor, week.employee_id);
  const targetPeriod = await repoResolveAdjustmentPeriod("WEEK", weekId);
  if (!targetPeriod) throw new HttpError(404, "HR_TIMESHEET_NOT_FOUND", "Semaine introuvable.");
  await assertPeriodOpen(week.employee_id, targetPeriod.from, targetPeriod.to);
  if (week.validation_status === "VALIDATED" || week.validation_status === "EXPORTED") {
    throw new HttpError(409, "HR_ALREADY_VALIDATED", "Semaine déjà validée ou exportée.");
  }
  return withTransaction(async (client) => {
    await lockKilometerPeriod(client,"journey");
    await repoLockEmployeeTimeEvents(week.employee_id,client);
    await assertPeriodOpen(week.employee_id,targetPeriod.from,targetPeriod.to,client);
    const days = await refreshWeeklyTimesheet(client,week.employee_id,targetPeriod.from,true);
    if (days.days.some(d => d.review?.latest?.status === "REQUESTED"))
      throw new HttpError(409,"HR_ALREADY_PENDING","Traitez les demandes de la semaine avant validation.");
    assertReviewedTotals(shown,days.worked_minutes,days.contract_minutes,0);
    if (shown && days.days.some(d=>d.review?.validation_status==="DRAFT" || d.review?.validation_status==="TO_REVIEW")) {
      throw new HttpError(409,"HR_UNVALIDATED_DAYS","Validez toutes les journées de la semaine avant son total.");
    }
    for (const day of days.days) {
      if (day.review && day.benefits) await repoRecordBenefits(client,day.review.day_id,day.benefits);
    }
    const updated = await repoSetWeekValidation(client, weekId, "VALIDATED", actor.id);
    if (!updated) throw new HttpError(409, "HR_ALREADY_VALIDATED", "Semaine déjà validée ou exportée.");
    await insertAuditLog(client, audit, {
      action: "temps-deplacements.week.validated",
      entity_type: "hr_timesheet_weeks",
      entity_id: weekId,
      details: { validation_status: "VALIDATED" },
    });
    return updated;
  });
}

// -------------------------------------------------------------- Périmètre équipe (lecture)
export async function teamToday(actor: Actor): Promise<{
  date: string;
  employees: Array<{ employee: { id: string; matricule: string; service: string | null }; timesheet: Awaited<ReturnType<typeof computeDailyTimesheet>> }>;
}> {
  const isPriv = isHrPrivileged(actor);
  const employees = await repoListTeamEmployees({ managerUserId: actor.id, isPrivileged: isPriv });
  const date = todayParis();
  const rows = await Promise.all(
    employees.map(async (e) => ({
      employee: { id: e.id, matricule: e.matricule, service: e.service },
      timesheet: await computeDailyTimesheet(e.id, date),
    }))
  );
  return { date, employees: rows };
}

export async function teamAnomalies(actor: Actor, date?: string) {
  const isPriv = isHrPrivileged(actor);
  const d = date ?? todayParis();
  const anomalies = await repoListTeamAnomaliesForDate({ managerUserId: actor.id, isPrivileged: isPriv, date: d });
  return { date: d, anomalies };
}
