// src/module/pieces-techniques/controllers/pieces-techniques.controller.ts
import { canWriteStockArticles } from "../../stock/stock-article.permissions"
import type { Request, RequestHandler } from "express"
import db from "../../../config/database"
import { canReadWorkshopLinks } from "../services/affaire-work-order-access"
import { repoFindIdempotentPieceCreate } from "../repository/create-drafts.repository"
import { generatePieceTechniqueBusinessCode } from "../../../shared/codes/code-generator.service"
import { getDocumentStoragePath, resolveCerpStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"
import { createCreationSnapshotHandlers } from "../../../shared/authoritative-documents/creation-snapshot-http"
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download"
import {
  achatIdParamSchema,
  addAchatSchema,
  addBomLineSchema,
  linkAffaireSchema,
  addOperationSchema,
  affaireIdParamSchema,
  affaireOnlyParamSchema,
  bomLineIdParamSchema,
  createPieceTechniqueSchema,
  createSubPieceTechniqueSchema,
  documentIdParamSchema,
  getPieceTechniqueQuerySchema,
  idParamSchema,
  fabricationTreeQuerySchema,
  listPiecesTechniquesQuerySchema,
  operationIdParamSchema,
  pieceTechniqueStatusSchema,
  pieceTechniqueCodePreviewSchema,
  reorderSchema,
  updateAchatSchema,
  updateBomLineSchema,
  updateOperationSchema,
  updatePieceTechniqueSchema,
  type CreatePieceTechniqueBodyDTO,
  type AddAchatBodyDTO,
  type AddBomLineBodyDTO,
  type LinkAffaireBodyDTO,
  type AddOperationBodyDTO,
  type PieceTechniqueStatusBodyDTO,
  type ReorderBodyDTO,
  type UpdateAchatBodyDTO,
  type UpdateBomLineBodyDTO,
  type UpdateOperationBodyDTO,
  type UpdatePieceTechniqueBodyDTO,
} from "../validators/pieces-techniques.validators"
import {
  addAchatSVC,
  addBomLineSVC,
  addOperationSVC,
  deleteAchatSVC,
  deleteBomLineSVC,
  deleteOperationSVC,
  deletePieceTechniqueSVC,
  getPieceTechniqueFabricationTreeSVC,
  getPieceTechniqueSVC,
  listPieceTechniquesSVC,
  pieceTechniquesSummarySVC,
  reorderAchatsSVC,
  reorderBomSVC,
  reorderOperationsSVC,
  updateAchatSVC,
  updateBomLineSVC,
  updateOperationSVC,
  updatePieceTechniqueSVC,
  updatePieceTechniqueStatusSVC,
  createPieceTechniqueSVC,
  pieceTechniqueCreateCompatibleRequestHashes,
  createPieceTechniqueWithReplaySVC,
  attachPieceTechniqueDocumentsSVC,
  downloadPieceTechniqueDocumentSVC,
  listPieceTechniqueDocumentsSVC,
  linkPieceTechniqueAffaireSVC,
  listAffairePieceTechniquesSVC,
  listPieceTechniqueAffairesSVC,
  removePieceTechniqueDocumentSVC,
  unlinkPieceTechniqueAffaireSVC,
} from "../services/pieces-techniques.service"

import type { AuditContext } from "../repository/pieces-techniques.repository"

function parseIncludeSet(req: Request) {
  const parsed = getPieceTechniqueQuerySchema.safeParse(req.query)
  const includeStr = parsed.success ? parsed.data.include : ""
  return new Set(
    includeStr
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  )
}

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

const pieceTechniqueCreationSnapshotHandlers = createCreationSnapshotHandlers({
  entityType: "piece-technique",
  documentKind: "TECHNICAL_PIECE_CREATION_SNAPSHOT",
  parseEntityId: (req) => idParamSchema.parse({ params: req.params }).params.id,
  // This is intentionally only the root card check: versions, BOM, operations
  // and other child changes never issue another creation snapshot.
  canReadEntity: async (id) => Boolean(await getPieceTechniqueSVC(id, new Set())),
  baseUrl: (id) => `/pieces-techniques/${encodeURIComponent(id)}/creation-snapshot`,
})

export const getPieceTechniqueCreationSnapshot = pieceTechniqueCreationSnapshotHandlers.metadata
export const previewPieceTechniqueCreationSnapshot = pieceTechniqueCreationSnapshotHandlers.preview
export const downloadPieceTechniqueCreationSnapshot = pieceTechniqueCreationSnapshotHandlers.download
export const printPieceTechniqueCreationSnapshot = pieceTechniqueCreationSnapshotHandlers.printIntent

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/

/**
 * #227 — clé d'idempotence de création. Un double-clic, un « Continuer » rejoué après une
 * coupure réseau ou un retour arrière ne doivent pas produire deux pièces techniques.
 * Le client génère la clé une fois par parcours ; le serveur renvoie la même pièce.
 * Sans en-tête, le comportement reste celui d'avant : la création se fait, sans filet.
 */
const createTechnicalPiece = (schema: typeof createPieceTechniqueSchema): RequestHandler => async (req, res, next) => {
  try {
    const audit = buildAuditContext(req)
    const body: CreatePieceTechniqueBodyDTO = schema.parse({ body: req.body }).body

    const rawKey = req.headers["idempotency-key"]
    const idempotencyKey = typeof rawKey === "string" ? rawKey.trim() : ""
    if (idempotencyKey && !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new HttpError(
        400,
        "IDEMPOTENCY_KEY_INVALID",
        "Idempotency-Key doit faire 8 à 128 caractères alphanumériques (., :, -, _ admis)."
      )
    }

    if (!idempotencyKey) {
      const out = await createPieceTechniqueSVC(body, audit)
      res.status(201).json(out)
      return
    }

    const compatibleRequestHashes = new Set(pieceTechniqueCreateCompatibleRequestHashes(body))
    const replay = await repoFindIdempotentPieceCreate(idempotencyKey)
    if (replay) {
      // Même clé, charge différente : c'est une erreur d'appelant, pas un rejeu. On refuse
      // plutôt que de renvoyer une pièce qui ne correspond pas à ce qui vient d'être envoyé.
      if (!compatibleRequestHashes.has(replay.request_hash)) {
        throw new HttpError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "Cette clé d'idempotence a déjà servi pour une autre pièce. Relancez la création avec une nouvelle clé."
        )
      }
      const existing = await getPieceTechniqueSVC(replay.piece_technique_id, new Set(["nomenclature", "operations", "achats"]))
      if (existing) {
        res.status(200).json(existing)
        return
      }
    }

    // La clé entre dans LA MÊME transaction que l'insertion métier. Le pré-contrôle
    // ci-dessus optimise le rejeu séquentiel ; l'unicité en base tranche les courses.
    const out = await createPieceTechniqueWithReplaySVC(body, audit, idempotencyKey, canWriteStockArticles(req.user))
    res.status(out.replayed ? 200 : 201).json(out.piece)
  } catch (err) {
    next(err)
  }
}
export const createPieceTechnique = createTechnicalPiece(createPieceTechniqueSchema)
export const createSubPieceTechnique = createTechnicalPiece(createSubPieceTechniqueSchema)

export const previewPieceTechniqueCode: RequestHandler = async (req, res, next) => {
  try {
    const query = pieceTechniqueCodePreviewSchema.parse({ query: req.query }).query
    const indiceExterne = query.sans_indice === "true" || query.sans_indice === "1" ? "NA" : query.indice_externe
    if (!indiceExterne) {
      throw new HttpError(400, "INDEX_REQUIRED", "External index is required unless Sans indice is selected.")
    }
    const code = await generatePieceTechniqueBusinessCode(db, {
      clientId: query.client_id ?? null,
      clientCode: query.code_client ?? null,
      planReference: query.plan_reference,
      indiceExterne,
    })
    res.json({ code: code+(query.plan_version ? "-V"+query.plan_version.toUpperCase() : ""), authoritative: false, source: "server-preview" })
  } catch (err) {
    next(err)
  }
}

export const listPieceTechniques: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listPiecesTechniquesQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }

    const out = await listPieceTechniquesSVC(parsed.data)
    res.json(out)
  } catch (err) {
    next(err)
  }
}

/**
 * #146 — Agrégat de synthèse de la landing, en LECTURE SEULE.
 *
 * Répond au défaut central de l'ancien écran : des indicateurs calculés sur les vingt
 * lignes affichées et présentés comme des totaux. Ici, le périmètre est exactement celui
 * de la liste — mêmes filtres, même `WHERE` — donc `summary.total` est le total de la
 * liste, par construction et non par espoir.
 */
export const getPieceTechniquesSummary: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listPiecesTechniquesQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" })
      return
    }

    const out = await pieceTechniquesSummarySVC(parsed.data)
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const getPieceTechnique: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const includes = parseIncludeSet(req)
    const withOrders = includes.has("affaires") && await canReadWorkshopLinks(req.user?.id, req.businessCompanyAccess?.context.module_keys)
    const out = await getPieceTechniqueSVC(id, includes, withOrders)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const getPieceTechniqueFabricationTree: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const {version_id}=fabricationTreeQuerySchema.parse({query:req.query}).query
    const out = await getPieceTechniqueFabricationTreeSVC(id,version_id)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const updatePieceTechnique: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const body: UpdatePieceTechniqueBodyDTO = updatePieceTechniqueSchema.parse({ body: req.body }).body
    const out = await updatePieceTechniqueSVC(id, body, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const deletePieceTechnique: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const ok = await deletePieceTechniqueSVC(id, audit)
    if (!ok) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const duplicatePieceTechnique: RequestHandler = async (req, res, next) => {
  try {
    idParamSchema.parse({ params: req.params })
    throw new HttpError(409, "VERSION_WORKFLOW_REQUIRED", "Créez une nouvelle version plutôt que de dupliquer une pièce technique.")
  } catch (err) {
    next(err)
  }
}

export const updatePieceTechniqueStatus: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const body: PieceTechniqueStatusBodyDTO = pieceTechniqueStatusSchema.parse({ body: req.body }).body
    const out = await updatePieceTechniqueStatusSVC(id, body, audit)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

/** Archive the catalogue record while keeping its stable code and all OF links. */
export const archivePieceTechnique:RequestHandler=async(req,res,next)=>{
  try{
    const {id}=idParamSchema.parse({params:req.params}).params
    const result=await updatePieceTechniqueStatusSVC(id,{next_statut:'OBSOLETE',commentaire:'Archivage de la pièce technique.'},buildAuditContext(req))
    if(!result)throw new HttpError(404,'PIECE_NOT_FOUND','Pièce technique introuvable.')
    res.json(result)
  }catch(error){next(error)}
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

export const listPieceTechniqueDocuments: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const out = await listPieceTechniqueDocumentsSVC(id)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const attachPieceTechniqueDocuments: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const files = getMulterFiles(req)
    // Le type arrive en champ de formulaire multipart : il voyage avec les fichiers,
    // dans la même requête, donc un dépôt ne peut pas atterrir non typé par accident.
    const rawType = (req.body as Record<string, unknown> | undefined)?.document_type_code
    const documentTypeCode = typeof rawType === "string" && rawType.trim() ? rawType.trim() : null
    const out = await attachPieceTechniqueDocumentsSVC(id, files, audit, { documentTypeCode })
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const removePieceTechniqueDocument: RequestHandler = async (req, res, next) => {
  try {
    const { id, docId } = documentIdParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const out = await removePieceTechniqueDocumentSVC(id, docId, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const downloadPieceTechniqueDocument: RequestHandler = async (req, res, next) => {
  try {
    const { id, docId } = documentIdParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const doc = await downloadPieceTechniqueDocumentSVC(id, docId, audit)
    if (!doc) {
      res.status(404).json({ error: "Not found" })
      return
    }

    const baseDir = getDocumentStoragePath("pieces-techniques")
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
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
      next(new HttpError(404, "FILE_NOT_FOUND", "File not found"))
      return
    }
    next(err)
  }
}

export const listPieceTechniqueAffaires: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const withOrders = await canReadWorkshopLinks(req.user?.id, req.businessCompanyAccess?.context.module_keys)
    const out = await listPieceTechniqueAffairesSVC(id, withOrders)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const listAffairePieceTechniques: RequestHandler = async (req, res, next) => {
  try {
    const { affaireId } = affaireOnlyParamSchema.parse({ params: req.params }).params
    const out = await listAffairePieceTechniquesSVC(affaireId)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.json(out)
  } catch (err) {
    next(err)
  }
}

export const linkPieceTechniqueAffaire: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const body: LinkAffaireBodyDTO = linkAffaireSchema.parse({ body: req.body }).body
    const out = await linkPieceTechniqueAffaireSVC(id, body.affaire_id, body.role, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const unlinkPieceTechniqueAffaire: RequestHandler = async (req, res, next) => {
  try {
    const { id, affaireId } = affaireIdParamSchema.parse({ params: req.params }).params
    const audit = buildAuditContext(req)
    const out = await unlinkPieceTechniqueAffaireSVC(id, affaireId, audit)
    if (out === null) {
      res.status(404).json({ error: "Not found" })
      return
    }
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const addBomLine: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as AddBomLineBodyDTO
    const out = await addBomLineSVC(id, body)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateBomLine: RequestHandler = async (req, res, next) => {
  try {
    const { id, lineId } = bomLineIdParamSchema.parse({ params: req.params }).params
    const body = req.body as UpdateBomLineBodyDTO
    const out = await updateBomLineSVC(id, lineId, body)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteBomLine: RequestHandler = async (req, res, next) => {
  try {
    const { id, lineId } = bomLineIdParamSchema.parse({ params: req.params }).params
    const ok = await deleteBomLineSVC(id, lineId)
    if (!ok) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const reorderBom: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as ReorderBodyDTO
    const out = await reorderBomSVC(id, body.order)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const addOperation: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as AddOperationBodyDTO
    const out = await addOperationSVC(id, body)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateOperation: RequestHandler = async (req, res, next) => {
  try {
    const { id, opId } = operationIdParamSchema.parse({ params: req.params }).params
    const body = req.body as UpdateOperationBodyDTO
    const out = await updateOperationSVC(id, opId, body)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteOperation: RequestHandler = async (req, res, next) => {
  try {
    const { id, opId } = operationIdParamSchema.parse({ params: req.params }).params
    const ok = await deleteOperationSVC(id, opId)
    if (!ok) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const reorderOperations: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as ReorderBodyDTO
    const out = await reorderOperationsSVC(id, body.order)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const addAchat: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as AddAchatBodyDTO
    const out = await addAchatSVC(id, body, buildAuditContext(req))
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(201).json(out)
  } catch (err) {
    next(err)
  }
}

export const updateAchat: RequestHandler = async (req, res, next) => {
  try {
    const { id, achatId } = achatIdParamSchema.parse({ params: req.params }).params
    const body = req.body as UpdateAchatBodyDTO
    const out = await updateAchatSVC(id, achatId, body, buildAuditContext(req))
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}

export const deleteAchat: RequestHandler = async (req, res, next) => {
  try {
    const { id, achatId } = achatIdParamSchema.parse({ params: req.params }).params
    const ok = await deleteAchatSVC(id, achatId)
    if (!ok) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(204).send()
  } catch (err) {
    next(err)
  }
}

export const reorderAchats: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params
    const body = req.body as ReorderBodyDTO
    const out = await reorderAchatsSVC(id, body.order)
    if (!out) {
      res.status(404).json({ error: "Not found" })
      return
    }
    res.status(200).json(out)
  } catch (err) {
    next(err)
  }
}
