// src/module/pieces-techniques/controllers/versions.controller.ts
// GPAO B2.1 — HTTP handlers des versions/indices.
import type { Request, RequestHandler } from "express"
import { HttpError } from "../../../utils/httpError"
import { canWritePieceTechnique, describePieceTechniquePermissions } from "../pieces-techniques.permissions"
import { requestHasGrantedAccountModuleAccess } from "../../access-control/context/account-module-access.context"
import { parseUuidRouteParam } from "../../../utils/routeParams"
import type { AuditContext } from "../repository/pieces-techniques.repository"
import {
  createNextVersionSchema,
  createVersionSchema,
  updateVersionSchema,
  finalizeVersionSchema,
  publishVersionSchema,
  versionStatusSchema,
  preparePieceEditSchema,
} from "../validators/versions.validators"
import {
  createNextVersionSVC,
  createVersionSVC,
  listVersionsSVC,
  updateVersionSVC,
  updateVersionStatusSVC,
  finalizeVersionSVC,
  publishVersionSVC,
  preparePieceEditSVC,
} from "../services/versions.service"

function buildAuditContext(req: Request): AuditContext {
  const user = req.user
  if (!user) throw new HttpError(401, "UNAUTHORIZED", "Authentication required")
  const forwardedFor = req.headers["x-forwarded-for"]
  const ipFromHeader = typeof forwardedFor === "string" ? forwardedFor.split(",")[0]?.trim() : null
  const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null
  const pageKey = typeof req.headers["x-page-key"] === "string" ? req.headers["x-page-key"] : null
  const clientSessionId =
    typeof req.headers["x-client-session-id"] === "string"
      ? req.headers["x-client-session-id"]
      : typeof req.headers["x-session-id"] === "string"
        ? req.headers["x-session-id"]
        : null
  return {
    user_id: user.id,
    ip: ipFromHeader ?? req.ip ?? null,
    user_agent: ua,
    device_type: null,
    os: null,
    browser: null,
    path: req.originalUrl ?? null,
    page_key: pageKey,
    client_session_id: clientSessionId,
  }
}

export const listVersions: RequestHandler = async (req, res, next) => {
  try {
    const items = await listVersionsSVC(parseUuidRouteParam(req.params, "id"))
    res.json(items)
  } catch (err) {
    next(err)
  }
}

export const preparePieceEdit: RequestHandler = async(req,res,next)=>{
  try{
    if(!requestHasGrantedAccountModuleAccess(req)&&!canWritePieceTechnique(req.user))throw new HttpError(403,'PIECE_WRITE_FORBIDDEN','Le droit de modification des pièces techniques est requis.')
    preparePieceEditSchema.parse({body:req.body})
    const result=await preparePieceEditSVC(parseUuidRouteParam(req.params,'id'),buildAuditContext(req))
    res.status(result.created?201:200).json(result)
  }catch(error){next(error)}
}

export const createVersion: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = createVersionSchema.parse({ body: req.body }).body
    const out = await createVersionSVC(parseUuidRouteParam(req.params, "id"), body, audit)
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateVersion: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = updateVersionSchema.parse({ body: req.body }).body
    const out = await updateVersionSVC(
      parseUuidRouteParam(req.params, "id"),
      parseUuidRouteParam(req.params, "versionId"),
      body,
      audit
    )
    if (!out) throw new HttpError(404, "NOT_FOUND", "Version introuvable")
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const updateVersionStatus: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = versionStatusSchema.parse({ body: req.body }).body
    const out = await updateVersionStatusSVC(
      parseUuidRouteParam(req.params, "id"),
      parseUuidRouteParam(req.params, "versionId"),
      body,
      audit
    )
    if (!out) throw new HttpError(404, "NOT_FOUND", "Version introuvable")
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const finalizeVersion: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    // Resolve the very same permissions exposed by GET /permissions. Neither
    // approval nor routing publication implies permission to activate a piece.
    const permissions = describePieceTechniquePermissions(req.user)
    if (!permissions.can_write) {
      throw new HttpError(403, "PIECE_WRITE_FORBIDDEN", "La modification de la pièce est interdite.")
    }
    if (!permissions.can_validate) {
      throw new HttpError(403, "PIECE_VERSION_APPROVAL_FORBIDDEN", "La validation de la pièce est interdite.")
    }
    const body = finalizeVersionSchema.parse({body: req.body}).body
    res.json(await finalizeVersionSVC(
      parseUuidRouteParam(req.params, "id"), parseUuidRouteParam(req.params, "versionId"), body, audit
    ))
  } catch (error) { next(error) }
}

export const publishVersion: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = publishVersionSchema.parse({ body: req.body }).body
    const out = await publishVersionSVC(
      parseUuidRouteParam(req.params, "id"),
      parseUuidRouteParam(req.params, "versionId"),
      body,
      audit
    )
    if (!out) throw new HttpError(404, "NOT_FOUND", "Version introuvable")
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createNextVersion: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = createNextVersionSchema.parse({ body: req.body }).body
    const out = await createNextVersionSVC(
      parseUuidRouteParam(req.params, "id"),
      parseUuidRouteParam(req.params, "versionId"),
      body,
      audit
    )
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}
