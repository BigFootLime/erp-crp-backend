import { z } from "zod";
import { asyncHandler } from "../../../utils/asyncHandler";
import { profileSchema, noteSchema } from "../domain/workday-benefits";
import * as svc from "../services/workday-benefits.service";
import { uuidParamsSchema } from "../validators/temps-deplacements.validators";
import { buildAuditContext, requireUser } from "./temps-deplacements.controller";

const monthQuery = z.object({month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)}).strict();
const dayQuery = z.object({date:z.iso.date()}).strict();

export const getDefaults = asyncHandler(async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  res.json(await svc.listWorkDefaults(requireUser(req),uuidParamsSchema.parse(req.params).id));
});
export const putDefaults = asyncHandler(async(req,res)=>{
  res.json(await svc.saveWorkDefaults(requireUser(req),uuidParamsSchema.parse(req.params).id,profileSchema.parse(req.body),buildAuditContext(req)));
});
export const getMonth = asyncHandler(async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  res.json(await svc.myStatement(requireUser(req),monthQuery.parse(req.query).month));
});
export const getNote = asyncHandler(async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  res.json(await svc.privateNote(requireUser(req),dayQuery.parse(req.query).date));
});
export const putNote = asyncHandler(async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  res.json(await svc.savePrivateNote(requireUser(req),noteSchema.parse(req.body)));
});
