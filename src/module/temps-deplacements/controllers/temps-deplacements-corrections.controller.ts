import type { Request, Response } from "express";
import { z } from "zod";
const decisionBody = z.object({reply:z.string().trim().min(1).max(1000).optional()}).strict();
import { asyncHandler } from "../../../utils/asyncHandler";
import * as svc from "../services/temps-deplacements-corrections.service";
import {
  createAdjustmentSchema,
  teamAnomaliesQuerySchema,
  uuidParamsSchema,
} from "../validators/temps-deplacements.validators";
import { repoResolveTargetEmployeeId } from "../repository/temps-deplacements-corrections.repository";
import { repoGetEmployeeById } from "../repository/temps-deplacements.repository";
import { assertHrSensitiveAction } from "../middlewares/hr-sensitive-authorization.middleware";
import { buildAuditContext, requireUser } from "./temps-deplacements.controller";

// ------------------------------------------------------------------ Corrections (salarié + responsable)
export const postAdjustment = asyncHandler(async (req: Request, res: Response) => {
  let actor = requireUser(req);
  const body = createAdjustmentSchema.parse(req.body);
  const targetEmployeeId = await repoResolveTargetEmployeeId(body.target_type, body.target_id);
  if (targetEmployeeId) {
    const target = await repoGetEmployeeById(targetEmployeeId);
    if (target && target.user_id !== actor.id) {
      await assertHrSensitiveAction(req, "write");
      actor = requireUser(req);
    }
  }
  const adj = await svc.createAdjustment(actor, body, buildAuditContext(req));
  res.status(201).json(adj);
});

export const approveAdjustment = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const { id } = uuidParamsSchema.parse(req.params);
  const adj = await svc.decideAdjustment(actor, id, "APPROVED", buildAuditContext(req), decisionBody.parse(req.body ?? {}).reply);
  res.json(adj);
});

export const rejectAdjustment = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const { id } = uuidParamsSchema.parse(req.params);
  const adj = await svc.decideAdjustment(actor, id, "REJECTED", buildAuditContext(req), decisionBody.parse(req.body ?? {}).reply);
  res.json(adj);
});

export const getTeamAdjustments = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const approved = req.query.awaiting_validation === "1";
  res.json(await svc.listTeamAdjustments(actor,approved));
});

// ------------------------------------------------------------------ Validation jour / semaine
const totals = z.object({
  minutes: z.number().int().nonnegative(), expected:z.number().int().nonnegative(), missing:z.number().int().nonnegative(),
}).strict().optional();
export const validateDay = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const { id } = uuidParamsSchema.parse(req.params);
  const {expected_adjustment_id,shown} = z.object({expected_adjustment_id:z.string().uuid().optional(),shown:totals}).strict().parse(req.body ?? {});
  res.json(await svc.validateTimesheetDay(actor, id, buildAuditContext(req), expected_adjustment_id));
});

export const validateWeek = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const { id } = uuidParamsSchema.parse(req.params);
  const {shown} = z.object({shown:totals}).strict().parse(req.body ?? {});
  res.json(await svc.validateTimesheetWeek(actor, id, buildAuditContext(req), shown));
});

// ------------------------------------------------------------------ Périmètre équipe (lecture)
export const getTeamToday = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  res.json(await svc.teamToday(actor));
});

export const getTeamAnomalies = asyncHandler(async (req: Request, res: Response) => {
  const actor = requireUser(req);
  const { date } = teamAnomaliesQuerySchema.parse(req.query);
  res.json(await svc.teamAnomalies(actor, date));
});
