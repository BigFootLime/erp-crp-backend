import { z } from "zod";
import { asyncHandler } from "../../../utils/asyncHandler";
import {
  repoBindSymmetricOfSplit, repoGetSymmetricOfSplit, repoReleaseSymmetricOfSplit,
} from "../repository/symmetric-of-split.repository";
import { ofIdParamSchema } from "../validators/production.validators";
import { buildAuditContext } from "./production.controller";
import { requestHasGrantedAccountModuleAccess } from "../../access-control/context/account-module-access.context";
import { roleHasOfCapability } from "../domain/of-rbac";

const bindSchema = z.object({
  leftOfId: z.number().int().positive(),
  rightOfId: z.number().int().positive(),
  idempotencyKey: z.string().uuid(),
}).strict();

const releaseSchema = z.object({ inspectionVersionId: z.string().uuid() }).strict();

export const getSymmetricOfSplit = asyncHandler(async (req, res) => {
  const { params } = ofIdParamSchema.parse({ params: req.params });
  const state = await repoGetSymmetricOfSplit(params.id);
  const granted = requestHasGrantedAccountModuleAccess(req);
  res.json({ ...state,
    can_bind: state.enabled && (granted || roleHasOfCapability(req.user?.role, "generate")),
    can_release: state.enabled && state.split?.members.every(member => member.operation_id !== null) === true
      && (granted || roleHasOfCapability(req.user?.role, "operate")),
  });
});

export const bindSymmetricOfSplit = asyncHandler(async (req, res) => {
  const { params } = ofIdParamSchema.parse({ params: req.params });
  res.status(201).json(await repoBindSymmetricOfSplit(params.id, bindSchema.parse(req.body), buildAuditContext(req)));
});

export const releaseSymmetricOfSplit = asyncHandler(async (req, res) => {
  const { params } = ofIdParamSchema.parse({ params: req.params });
  const { inspectionVersionId } = releaseSchema.parse(req.body);
  res.json(await repoReleaseSymmetricOfSplit(params.id, inspectionVersionId, buildAuditContext(req)));
});
