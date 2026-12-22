import { recordHistory } from "../../../shared/provenance/record-history";
import type { Request, RequestHandler, Response } from "express"
import { requireTreatmentReturnAccess } from "./receipt-processing.controller"

import { getDocumentStoragePath, resolveCerpStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download"
import type { AuditContext } from "../repository/receptions.repository"
import {
  addMeasurementSchema,
  attachDocumentsBodySchema,
  createLineSchema,
  createLotForLineSchema,
  createReceptionSchema,
  docIdParamSchema,
  lineIdParamSchema,
  listReceptionsQuerySchema,
  patchReceptionSchema,
  receptionIdParamSchema,
  stockReceiptSchema,
  decideInspectionSchema,
} from "../validators/receptions.validators"
import {
  addIncomingMeasurementSVC,
  attachReceptionDocumentsSVC,
  createLotForLineSVC,
  createReceptionLineSVC,
  createReceptionSVC,
  createReceptionStockReceiptSVC,
  decideIncomingInspectionSVC,
  downloadReceptionDocumentSVC,
  getReceptionSVC,
  getReceptionsKpisSVC,
  listReceptionsSVC,
  patchReceptionSVC,
  removeReceptionDocumentSVC,
  startIncomingInspectionSVC,
} from "../services/receptions.service"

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

function getRequiredIdempotencyKey(req: Request): string {
  const value = req.headers["idempotency-key"]
  if (typeof value !== "string" || value.trim().length < 8 || value.trim().length > 200) {
    throw new HttpError(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "A valid Idempotency-Key header is required (8 to 200 characters)."
    )
  }
  return value.trim()
}

function isMulterFile(value: unknown): value is Express.Multer.File {
  if (typeof value !== "object" || value === null) return false
  const v = value as { path?: unknown; originalname?: unknown; mimetype?: unknown; size?: unknown }
  return typeof v.path === "string" && typeof v.originalname === "string" && typeof v.mimetype === "string" && typeof v.size === "number"
}

function getMulterFiles(req: Request): Express.Multer.File[] {
  const files = (req as Request & { files?: unknown }).files
  if (!Array.isArray(files)) return []
  return files.filter(isMulterFile)
}

async function sendDocumentFile(
  req: Request,
  res: Response,
  doc: { storage_path: string; mime_type: string; original_name: string }
) {
  const baseDir = getDocumentStoragePath("receptions")
  const absPath = resolveCerpStoragePath(doc.storage_path, baseDir)
  const rawDownload = (req.query as { download?: unknown } | undefined)?.download
  const download = rawDownload === true || rawDownload === "true" || rawDownload === "1" || rawDownload === 1
  await sendSecureStoredFile(res, {
    filePath: absPath,
    allowedRoots: [baseDir],
    filename: doc.original_name,
    mimeType: doc.mime_type,
    download,
  })
}

export const listReceptions: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listReceptionsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }
    const rights = await requireTreatmentReturnAccess(req)
    const out = await listReceptionsSVC(parsed.data, rights.documents ? undefined : req.user!.id)
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const getReceptionsKpis: RequestHandler = async (req, res, next) => {
  try {
    const rights = await requireTreatmentReturnAccess(req)
    const out = await getReceptionsKpisSVC(!rights.documents)
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createReception: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = createReceptionSchema.parse({ body: req.body }).body
    const out = await createReceptionSVC(body, audit)

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const getReception: RequestHandler = async (req, res, next) => {
  try {
    const { id } = receptionIdParamSchema.parse({ params: req.params }).params
    const rights = await requireTreatmentReturnAccess(req)
    const out = await getReceptionSVC(id, rights.documents ? undefined : req.user!.id)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    const lines = req.query.include_service_receipts === "1" ? out.lines : out.lines.filter(line => line.article_id !== null)
    res.json({
      ...out,
      ...await recordHistory(req,"receptions_fournisseurs",id),
      lines: req.terminal ? lines.map(line => line.processing?.operatorControl
        ? { ...line, processing: { ...line.processing, operatorControl: undefined } }
        : line) : lines,
    })
  } catch (err) {
    next(err)
  }
}

export const patchReception: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = receptionIdParamSchema.parse({ params: req.params }).params
    const patch = patchReceptionSchema.parse({ body: req.body }).body
    const out = await patchReceptionSVC(id, patch, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createReceptionLine: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = receptionIdParamSchema.parse({ params: req.params }).params
    const body = createLineSchema.parse({ body: req.body }).body
    const out = await createReceptionLineSVC(id, body, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const createLotForReceptionLine: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, lineId } = lineIdParamSchema.parse({ params: req.params }).params
    const body = createLotForLineSchema.parse({ body: req.body }).body
    const out = await createLotForLineSVC(id, lineId, body, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const attachReceptionDocuments: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = receptionIdParamSchema.parse({ params: req.params }).params
    const body = attachDocumentsBodySchema.parse(req.body)
    const files = getMulterFiles(req)
    const rights = await requireTreatmentReturnAccess(req)
    const out = await attachReceptionDocumentsSVC(id, body, files, audit, !rights.documents)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const removeReceptionDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params
    const ok = await removeReceptionDocumentSVC(id, docId, audit)
    if (ok === null || ok === false) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const downloadReceptionDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params
    const rights = await requireTreatmentReturnAccess(req)
    const doc = await downloadReceptionDocumentSVC(id, docId, audit, !rights.documents)
    if (!doc) {
      res.status(404).json({ error: "Not found" })
      return
    }
    await sendDocumentFile(req, res, doc)
  } catch (err) {
    next(err)
  }
}

export const startIncomingInspection: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, lineId } = lineIdParamSchema.parse({ params: req.params }).params
    const out = await startIncomingInspectionSVC(id, lineId, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const addIncomingMeasurement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, lineId } = lineIdParamSchema.parse({ params: req.params }).params
    const body = addMeasurementSchema.parse({ body: req.body }).body
    const out = await addIncomingMeasurementSVC(id, lineId, body, audit)

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const decideIncomingInspection: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, lineId } = lineIdParamSchema.parse({ params: req.params }).params
    const body = decideInspectionSchema.parse({ body: req.body }).body
    const out = await decideIncomingInspectionSVC(id, lineId, body, audit)

    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const createReceptionStockReceipt: RequestHandler = async (req, res, next) => {
  try {
    const { requireReceiptProcessingAccess } = await import('./receipt-processing.controller');
    await requireReceiptProcessingAccess(req, true);
    const audit = buildAuditContext(req)
    const { id, lineId } = lineIdParamSchema.parse({ params: req.params }).params
    const body = stockReceiptSchema.parse({ body: req.body }).body
    const out = await createReceptionStockReceiptSVC(id, lineId, body, audit, getRequiredIdempotencyKey(req))
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }

    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}
