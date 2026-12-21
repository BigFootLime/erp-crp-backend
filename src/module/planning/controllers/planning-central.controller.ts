import type { RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../utils/asyncHandler";
import { buildAuditContext } from "./planning.controller";
import { readCentralResources, readCentralSettings, readCentralSnapshot } from "../repository/planning-central.repository";
import { createCentralSimulation, getCentralSimulation, applyCentralSimulation, assertCentralActivation, unplanCentral } from "../services/planning-central.service";
import { centralApplySchema, centralSimulationSchema, centralWindowSchema, centralUnplanSchema, centralObservationsSchema } from "../validators/planning-central.validators";
import { requestHasElevatedAccountModuleAccess } from "../../access-control/context/account-module-access.context";
import { roleHasPlanningCapability } from "../domain/planning-rbac";
import pool from '../../../config/database';
import { readTaskObservations } from '../repository/duration-learning.repository';
import { HttpError } from '../../../utils/httpError';
import { previewCentralWindow } from '../services/planning-central.service';
import { centralPreviewSchema } from '../validators/planning-central.validators';
import {readCentralPage} from '../services/central-snapshot-pages';
import {readWorkshopCalendar,setWorkshopCalendar} from '../repository/workshop-calendar.repository';
import { DEFAULT_MACHINE_CAPACITY } from "../domain/resource-working-hours";
import { saveMachineHours } from "../repository/resource-working-hours.repository";
import { changeWorkshopStaffing, declareWorkshopPresence, getWorkshopPresence } from "../repository/workshop-presence.repository";
const key = (value: unknown) => typeof value === "string" ? value : "";
export const centralWorkshopCalendar: RequestHandler = asyncHandler(async(_req,res)=>{
  res.setHeader('Cache-Control','no-store');res.json(await readWorkshopCalendar());
});
export const centralSetWorkshopCalendar: RequestHandler = asyncHandler(async(req,res)=>{
  const input=z.object({calendar_id:z.string().guid(),expected_revision:z.string().regex(/^\d+$/)}).strict().parse(req.body);
  res.json(await setWorkshopCalendar(input,buildAuditContext(req),key(req.headers['idempotency-key'])));
});
export const centralPreview: RequestHandler = asyncHandler(async(req,res)=>{
  const input=centralPreviewSchema.parse(req.body), abort=new AbortController();
  const onClose=()=>{if(!res.writableEnded)abort.abort();};
  res.on('close',onClose);
  const start=performance.now();
  try {
    const result=await previewCentralWindow(input,abort.signal);
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Server-Timing',`planning;dur=${(performance.now()-start).toFixed(1)}`);
    res.json(result);
  } finally {res.off('close',onClose);}
});
export const centralObservations: RequestHandler = asyncHandler(async(req,res)=>{
  const operationId=z.string().guid().parse(req.params.operationId);
  const query=centralObservationsSchema.parse(req.query);
  const result=await readTaskObservations(pool,operationId,query.offset,query.limit,query.resource_id);
  if(!result)throw new HttpError(404,'PLANNING_TASK_NOT_FOUND','Opération introuvable.');
  res.setHeader('Cache-Control','no-store');res.json(result);
});
export const centralUnplan: RequestHandler = asyncHandler(async(req,res)=>{
  res.json(await unplanCentral(centralUnplanSchema.parse(req.body),buildAuditContext(req),key(req.headers["idempotency-key"])));
});
export const centralStatus: RequestHandler = asyncHandler(async (req,res)=>{
  res.setHeader("Cache-Control","no-store");res.json({apiVersion:2,combinedBoard:true,...await readCentralSettings(),
    canManageSchedule:requestHasElevatedAccountModuleAccess(req) || roleHasPlanningCapability(req.user?.role,"manage_schedule"),
    canReadCapacity:requestHasElevatedAccountModuleAccess(req) || roleHasPlanningCapability(req.user?.role,'read_capacity')});
});
export const centralWorkshopPresence: RequestHandler = asyncHandler(async(req,res)=>{
  const canSeeNames = requestHasElevatedAccountModuleAccess(req) || roleHasPlanningCapability(req.user?.role,"read_capacity");
  res.setHeader("Cache-Control","no-store");
  res.json(await getWorkshopPresence(req.user!.id,canSeeNames));
});
export const centralDeclarePresence: RequestHandler = asyncHandler(async(req,res)=>{
  const input = z.object({ present: z.boolean() }).strict().parse(req.body);
  res.json(await declareWorkshopPresence(req.user!.id,input.present,buildAuditContext(req),key(req.headers["idempotency-key"])));
});
export const centralSetMachineHours: RequestHandler = asyncHandler(async(req,res)=>{
  const machineId = z.string().guid().parse(req.params.machineId);
  const input = z.object({ dailyMinutes:z.number().int().min(1).max(DEFAULT_MACHINE_CAPACITY).nullable(), revision:z.string().regex(/^\d+$/) }).strict().parse(req.body);
  res.json(await saveMachineHours({...input,machineId},buildAuditContext(req),key(req.headers["idempotency-key"])));
});
export const centralSetStaffing: RequestHandler = asyncHandler(async(req,res)=>{
  const input = z.object({ expectedPeople:z.number().int().min(1).max(1000).nullable(), revision:z.string().regex(/^\d+$/) }).strict().parse(req.body);
  res.json(await changeWorkshopStaffing(input.expectedPeople,input.revision,buildAuditContext(req),key(req.headers["idempotency-key"])));
});
export const centralResourceCalendar: RequestHandler = asyncHandler(async(req,res)=>{
  const { from, to } = centralWindowSchema.parse(req.query);
  assertCentralActivation((await readCentralSettings()).activation,"READ");
  res.setHeader("Cache-Control","no-store");
  res.json(await readCentralResources(pool,from,to));
});
export const centralSnapshot: RequestHandler = asyncHandler(async(req,res)=>{
  const query=centralWindowSchema.parse(req.query);
  const snapshot=await readCentralPage(query);
  assertCentralActivation(snapshot.activation,"READ");
  res.setHeader("Cache-Control","no-store");res.json(snapshot);
});
export const centralSimulate: RequestHandler = asyncHandler(async(req,res)=>{
  const input=centralSimulationSchema.parse(req.body);
  res.status(201).json(await createCentralSimulation(input,buildAuditContext(req),key(req.headers["idempotency-key"])));
});
export const centralGetSimulation: RequestHandler = asyncHandler(async(req,res)=>{
  const id=z.string().guid().parse(req.params.id);
  res.setHeader("Cache-Control","no-store");res.json(await getCentralSimulation(id,buildAuditContext(req)));
});
export const centralApply: RequestHandler = asyncHandler(async(req,res)=>{
  const id=z.string().guid().parse(req.params.id),input=centralApplySchema.parse(req.body);
  res.json(await applyCentralSimulation(id,input.revision,buildAuditContext(req),key(req.headers["idempotency-key"])));
});

export const centralOfProcurement:RequestHandler=asyncHandler(async(req,res)=>{
 const ofId=z.coerce.number().int().positive().parse(req.params.ofId);
 const {readPlanningProcurement}=await import('../repository/planning-procurement.repository');
 const {consumableRights}=await import('../../production/controllers/consumable-procurement.controller');
 const rights=await consumableRights(req);res.setHeader('Cache-Control','no-store');
 res.json({...await readPlanningProcurement(ofId,rights.prices),canSave:requestHasElevatedAccountModuleAccess(req)||roleHasPlanningCapability(req.user?.role,'manage_schedule'),canPurchase:rights.purchase});
});
export const centralSaveOfProcurement:RequestHandler=asyncHandler(async(req,res)=>{
 const ofId=z.coerce.number().int().positive().parse(req.params.ofId);
 const {savePlanningProcurement,savePlanningProcurementSchema}=await import('../repository/planning-procurement.repository');
 const {consumableRights}=await import('../../production/controllers/consumable-procurement.controller');
 res.json(await savePlanningProcurement(ofId,savePlanningProcurementSchema.parse(req.body),buildAuditContext(req),(await consumableRights(req)).purchase));
});
export const centralAutoOf:RequestHandler=asyncHandler(async(req,res)=>{
 const ofId=z.coerce.number().int().positive().parse(req.params.ofId);
 const input=z.object({earliestStart:z.string().datetime({offset:true}),autoAssign:z.boolean().default(true)}).strict().parse(req.body);
 const {createOfAutoSimulation}=await import('../services/planning-central.service');
 res.status(201).json(await createOfAutoSimulation(ofId,input.earliestStart,input.autoAssign,buildAuditContext(req),key(req.headers['idempotency-key'])));
});
