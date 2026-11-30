import { z } from "zod";
import { asyncHandler } from "../../../utils/asyncHandler";
import { buildAuditContext } from "./production.controller";
import { ofIdParamSchema } from "../validators/production.validators";
import { createMachiningGroupSchema, machiningGroupPairSchema } from "../validators/machining-group.validators";
import {
  svcCreateMachiningGroup, svcGetMachiningGroup, svcPreviewMachiningGroup, svcUnlinkMachiningGroup,
} from "../services/production-workbench.service";

export const getMachiningGroup = asyncHandler(async (req, res) => {
  const { params } = ofIdParamSchema.parse({ params: req.params });
  res.json(await svcGetMachiningGroup(params.id));
});

export const previewMachiningGroup = asyncHandler(async (req, res) => {
  res.json(await svcPreviewMachiningGroup(machiningGroupPairSchema.parse(req.body)));
});

export const createMachiningGroup = asyncHandler(async (req, res) => {
  res.status(201).json(await svcCreateMachiningGroup(createMachiningGroupSchema.parse(req.body), buildAuditContext(req)));
});

export const unlinkMachiningGroup = asyncHandler(async (req, res) => {
  res.json(await svcUnlinkMachiningGroup(z.string().uuid().parse(req.params.id), buildAuditContext(req)));
});
