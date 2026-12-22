import { recordHistory } from "../../../shared/provenance/record-history";
import type { Request, RequestHandler, Response } from "express"

import { getDocumentStoragePath, resolveCerpStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"
import { createCreationSnapshotHandlers } from "../../../shared/authoritative-documents/creation-snapshot-http"
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download"
import type { AuditContext } from "../repository/fournisseurs.repository"
import {
  adresseIdParamSchema,
  archiveFournisseurSchema,
  attachDocumentsBodySchema,
  catalogueIdParamSchema,
  contactIdParamSchema,
  createAdresseSchema,
  createCatalogueSchema,
  createContactSchema,
  createFournisseurSchema,
  createHomologationSchema,
  docIdParamSchema,
  doublonQuerySchema,
  fournisseurIdParamSchema,
  homologationIdParamSchema,
  listCatalogueQuerySchema,
  listFournisseursQuerySchema,
  putFournisseurDomainesSchema,
  updateAdresseSchema,
  updateCatalogueSchema,
  updateContactSchema,
  updateFournisseurSchema,
  updateHomologationSchema,
} from "../validators/fournisseurs.validators"
import {
  archiveFournisseurSVC,
  attachFournisseurDocumentsSVC,
  createFournisseurAdresseSVC,
  createFournisseurCatalogueItemSVC,
  createFournisseurContactSVC,
  createFournisseurHomologationSVC,
  createFournisseurSVC,
  deactivateFournisseurSVC,
  deleteFournisseurAdresseSVC,
  deleteFournisseurCatalogueItemSVC,
  deleteFournisseurContactSVC,
  downloadFournisseurDocumentSVC,
  findDoublonsSVC,
  getFournisseurSVC,
  listFournisseurAdressesSVC,
  listFournisseurCatalogueSVC,
  listFournisseurContactsSVC,
  listFournisseurDocumentsSVC,
  listFournisseurDomainesSVC,
  listFournisseurEventsSVC,
  listFournisseurHomologationsSVC,
  listFournisseursSVC,
  removeFournisseurDocumentSVC,
  replaceFournisseurDomainesSVC,
  updateFournisseurAdresseSVC,
  updateFournisseurCatalogueItemSVC,
  updateFournisseurContactSVC,
  updateFournisseurHomologationSVC,
  updateFournisseurSVC,
} from "../services/fournisseurs.service"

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

const fournisseurCreationSnapshotHandlers = createCreationSnapshotHandlers({
  entityType: "fournisseur",
  documentKind: "SUPPLIER_CREATION_SNAPSHOT",
  parseEntityId: (req) => fournisseurIdParamSchema.parse({ params: req.params }).params.id,
  // Same authenticated read path as the supplier card, before looking up an archive.
  canReadEntity: async (id) => Boolean(await getFournisseurSVC(id)),
  baseUrl: (id) => `/fournisseurs/${encodeURIComponent(id)}/creation-snapshot`,
})

export const getFournisseurCreationSnapshot = fournisseurCreationSnapshotHandlers.metadata
export const previewFournisseurCreationSnapshot = fournisseurCreationSnapshotHandlers.preview
export const downloadFournisseurCreationSnapshot = fournisseurCreationSnapshotHandlers.download
export const printFournisseurCreationSnapshot = fournisseurCreationSnapshotHandlers.printIntent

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
  const baseDir = getDocumentStoragePath("fournisseurs")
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

export const listFournisseurs: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listFournisseursQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }
    res.json(await listFournisseursSVC(parsed.data))
  } catch (err) {
    next(err)
  }
}

export const findDoublons: RequestHandler = async (req, res, next) => {
  try {
    const parsed = doublonQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }
    res.json(await findDoublonsSVC(parsed.data))
  } catch (err) {
    next(err)
  }
}

export const createFournisseur: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body = createFournisseurSchema.parse({ body: req.body }).body
    res.status(201).json(await createFournisseurSVC(body, audit))
  } catch (err) {
    next(err)
  }
}

export const getFournisseur: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await getFournisseurSVC(id)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json({ ...out, ...await recordHistory(req,"fournisseurs",id) })
  } catch (err) {
    next(err)
  }
}

export const listFournisseurDomaines: RequestHandler = async (_req, res, next) => {
  try {
    res.json(await listFournisseurDomainesSVC())
  } catch (err) {
    next(err)
  }
}

export const replaceFournisseurDomaines: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = putFournisseurDomainesSchema.parse({ body: req.body }).body
    const out = await replaceFournisseurDomainesSVC(id, body, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const listFournisseurEvents: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await listFournisseurEventsSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const updateFournisseur: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = updateFournisseurSchema.parse({ body: req.body }).body
    const out = await updateFournisseurSVC(id, body, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    if (out === "conflict") {
      res.status(409).json({ error: "Le fournisseur a été modifié entre-temps. Rechargez avant de réenregistrer." })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const deactivateFournisseur: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const ok = await deactivateFournisseurSVC(id, audit)
    if (!ok) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const archiveFournisseur: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = archiveFournisseurSchema.parse({ body: req.body ?? {} }).body
    const out = await archiveFournisseurSVC(id, body?.motif ?? null, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json({ archived: true })
  } catch (err) {
    next(err)
  }
}

export const listFournisseurContacts: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await listFournisseurContactsSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createFournisseurContact: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = createContactSchema.parse({ body: req.body }).body
    const out = await createFournisseurContactSVC(id, body, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateFournisseurContact: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, contactId } = contactIdParamSchema.parse({ params: req.params }).params
    const body = updateContactSchema.parse({ body: req.body }).body
    const out = await updateFournisseurContactSVC(id, contactId, body, audit)
    if (out === null || out === false) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteFournisseurContact: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, contactId } = contactIdParamSchema.parse({ params: req.params }).params
    const out = await deleteFournisseurContactSVC(id, contactId, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const listFournisseurAdresses: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await listFournisseurAdressesSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createFournisseurAdresse: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = createAdresseSchema.parse({ body: req.body }).body
    const out = await createFournisseurAdresseSVC(id, body, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateFournisseurAdresse: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, adresseId } = adresseIdParamSchema.parse({ params: req.params }).params
    const body = updateAdresseSchema.parse({ body: req.body }).body
    const out = await updateFournisseurAdresseSVC(id, adresseId, body, audit)
    if (out === null || out === false) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteFournisseurAdresse: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, adresseId } = adresseIdParamSchema.parse({ params: req.params }).params
    const out = await deleteFournisseurAdresseSVC(id, adresseId, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const listFournisseurHomologations: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await listFournisseurHomologationsSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createFournisseurHomologation: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = createHomologationSchema.parse({ body: req.body }).body
    const out = await createFournisseurHomologationSVC(id, body, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateFournisseurHomologation: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, homologationId } = homologationIdParamSchema.parse({ params: req.params }).params
    const body = updateHomologationSchema.parse({ body: req.body }).body
    const out = await updateFournisseurHomologationSVC(id, homologationId, body, audit)
    if (out === null || out === false) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const listFournisseurCatalogue: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const parsed = listCatalogueQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }
    const out = await listFournisseurCatalogueSVC(id, parsed.data)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const createFournisseurCatalogueItem: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = createCatalogueSchema.parse({ body: req.body }).body
    const out = await createFournisseurCatalogueItemSVC(id, body, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateFournisseurCatalogueItem: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, catalogueId } = catalogueIdParamSchema.parse({ params: req.params }).params
    const body = updateCatalogueSchema.parse({ body: req.body }).body
    const out = await updateFournisseurCatalogueItemSVC(id, catalogueId, body, audit)
    if (out === null || out === false) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteFournisseurCatalogueItem: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, catalogueId } = catalogueIdParamSchema.parse({ params: req.params }).params
    const out = await deleteFournisseurCatalogueItemSVC(id, catalogueId, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const listFournisseurDocuments: RequestHandler = async (req, res, next) => {
  try {
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const out = await listFournisseurDocumentsSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const attachFournisseurDocuments: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id } = fournisseurIdParamSchema.parse({ params: req.params }).params
    const body = attachDocumentsBodySchema.parse(req.body)
    const files = getMulterFiles(req)
    if (!files.length) {
      res.status(400).json({ error: "No documents uploaded" })
      return
    }
    const out = await attachFournisseurDocumentsSVC(id, body, files, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const removeFournisseurDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params
    const out = await removeFournisseurDocumentSVC(id, docId, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const downloadFournisseurDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params
    const doc = await downloadFournisseurDocumentSVC(id, docId, audit)
    if (!doc) {
      res.status(404).json({ error: "Not found" })
      return
    }
    await sendDocumentFile(req, res, doc)
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
      next(new HttpError(404, "FILE_NOT_FOUND", "File not found"))
      return
    }
    next(err)
  }
}
