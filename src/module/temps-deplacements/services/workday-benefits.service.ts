import type { z } from "zod";
import { HttpError } from "../../../utils/httpError";
import { assertPeriodOpen, isHrPrivileged, type HrActor } from "../domain/temps-deplacements-policy";
import type { profileSchema, noteSchema } from "../domain/workday-benefits";
import { lockKilometerPeriod } from "../repository/kilometer-period-lock";
import { repoListDefaults, repoPrivateNote, repoSaveDefaults, repoSavePrivateNote, repoStatement } from "../repository/workday-benefits.repository";
import { insertAuditLog, repoGetEmployeeById, repoLockEmployeeTimeEvents, withTransaction, type AuditContext } from "../repository/temps-deplacements.repository";
import { resolveEmployeeFromUser } from "./temps-deplacements.service";

export async function listWorkDefaults(actor:HrActor, employeeId:string) {
  if (!isHrPrivileged(actor)) throw new HttpError(403,"HR_FORBIDDEN","Consultation réservée aux RH.");
  return repoListDefaults(employeeId);
}

export async function saveWorkDefaults(actor:HrActor, employeeId:string, input:z.infer<typeof profileSchema>, audit:AuditContext) {
  if (!actor.hrSensitiveWrite) throw new HttpError(403,"HR_FORBIDDEN","Modification réservée aux RH.");
  return withTransaction(async tx=>{
    await lockKilometerPeriod(tx,"journey");
    await repoLockEmployeeTimeEvents(employeeId,tx);
    const employee = await repoGetEmployeeById(employeeId,tx);
    if (!employee) throw new HttpError(404,"HR_EMPLOYEE_NOT_FOUND","Salarié introuvable.");
    // Une date d’effet couvre tous les jours jusqu’au changement suivant.
    const next = await tx.query<{until:string}>(
      `SELECT coalesce(min(effective_on)-1, DATE '9999-12-31')::text AS until
       FROM public.hr_work_defaults WHERE employee_id=$1 AND effective_on > $2::date`,
      [employeeId,input.effective_on]);
    await assertPeriodOpen(employeeId,input.effective_on,next.rows[0].until,tx);
    const settings = await repoSaveDefaults(tx, employeeId, actor.id, input);
    await insertAuditLog(tx,audit,{action:"temps-deplacements.work-defaults.saved",entity_type:"hr_employees",
      entity_id:employeeId, details:{effective_on:settings.effective_on,version:settings.version}});
    return settings;
  });
}

export async function myStatement(actor:HrActor, month:string) {
  const employee = await resolveEmployeeFromUser(actor.id);
  return repoStatement(employee.id,month);
}

export async function privateNote(actor:HrActor, date:string) {
  const employee = await resolveEmployeeFromUser(actor.id);
  return repoPrivateNote(employee.id,actor.id,date);
}

export async function savePrivateNote(actor:HrActor, input:z.infer<typeof noteSchema>) {
  const employee = await resolveEmployeeFromUser(actor.id);
  return withTransaction(tx=>repoSavePrivateNote(tx,employee.id,actor.id,input));
}
