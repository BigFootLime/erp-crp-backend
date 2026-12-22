import { recordHistory } from "../../../shared/provenance/record-history";
import type { Request, RequestHandler } from "express";
import path from "node:path";
import { z } from "zod";
import { HttpError } from "../../../utils/httpError";
import { companyRuntimeService } from "../../entreprises/runtime/company-runtime.service";
import { companyRuntimeConfiguration } from "../../entreprises/runtime/company-runtime.config";
import { getDocumentStoragePath } from "../../../utils/cerpStorage";
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download";
import { createCreationSnapshotHandlers } from "../../../shared/authoritative-documents/creation-snapshot-http";
import {
  createCommandeSVC,
  createQuickTechnicalPieceSVC,
  createCadreReleaseSVC,
  deleteCommandeSVC,
  deleteCadreReleaseLineSVC,
  duplicateCommandeSVC,
  getCadreReleaseSVC,
  confirmGenerateAffairesSVC,
  generateAffairesFromCommandeSVC,
  generateAffairesFromOrderSVC,
  analyzeCommandeStockSVC,
  getCommandeStockReceiptsSVC,
  getCommandeDocumentFileMetaSVC,
  getCommandeSVC,
  getCommandeWorkflowSVC,
  listCadreReleasesSVC,
  listCommandesSVC,
  previewAffairesFromCommandeSVC,
  runCommandeWorkflowActionSVC,
  updateCadreReleaseLineSVC,
  updateCadreReleaseSVC,
  updateCadreReleaseStatusSVC,
  updateCommandeSVC,
  updateCommandeWorkflowCheckpointSVC,
  addCadreReleaseLineSVC,
  cancelCadreReleaseSVC,
} from "../services/commande-client.service";
import {
  cadreReleaseStatusSchema,
  createQuickTechnicalPieceBodySchema,
  createCadreReleaseBodySchema,
  createCadreReleaseLineBodySchema,
  listCommandesQuerySchema,
  releaseIdParamSchema,
  releaseLineIdParamSchema,
  confirmGenerateAffairesSchema,
  generateAffairesSchema,
  generateAffairesV3Schema,
  runCommandeWorkflowActionBodySchema,
  updateCadreReleaseBodySchema,
  updateCadreReleaseLineBodySchema,
  updateCommandeWorkflowCheckpointBodySchema,
  type CreateCommandeBodyDTO,
} from "../validators/commande-client.validators";
import type { UploadedDocument } from "../types/commande-client.types";

function getParsedCommandeBody(req: Request): CreateCommandeBodyDTO | null {
  const body = req.parsedCommandeBody;
  if (!body) return null;
  return body as CreateCommandeBodyDTO;
}

function getUploadedDocuments(req: Request): UploadedDocument[] {
  const filesValue = (req as unknown as { files?: unknown }).files;
  const files = Array.isArray(filesValue) ? (filesValue as Express.Multer.File[]) : [];
  return files.map((f) => ({
    originalname: f.originalname,
    path: f.path,
    mimetype: f.mimetype,
    sha256: f.uploadSecurity?.sha256,
  }));
}

function parseIncludeSet(req: Request) {
  const raw = req.query.include;
  const includeStr = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  return new Set(
    includeStr
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  );
}

function resolveMimeType(value: string | null | undefined): string {
  const t = String(value ?? "").trim().toLowerCase();
  if (!t) return "application/octet-stream";
  if (t === "pdf" || t.includes("pdf")) return "application/pdf";
  if (t.includes("/")) return t;
  return "application/octet-stream";
}

function safeExtFromName(name: string): string {
  const extCandidate = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]+$/.test(extCandidate) && extCandidate.length <= 10 ? extCandidate : "";
}

function getUserId(req: Request): number {
  const userId = typeof req.user?.id === "number" ? req.user.id : null;
  if (!userId) throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
  return userId;
}

function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value === "string" && value.length > 0) return value;
  throw new HttpError(400, "INVALID_ROUTE_PARAM", `${name} must be a string`);
}

const commandeCreationSnapshotHandlers = createCreationSnapshotHandlers({
  entityType: "commande-client",
  documentKind: "CUSTOMER_ORDER_CREATION_SNAPSHOT",
  parseEntityId: (req) => routeParam(req, "id"),
  // Route-level acknowledgement export RBAC is retained; this root lookup keeps a
  // missing/out-of-scope order from becoming an archive metadata oracle.
  canReadEntity: async (id) => Boolean(await getCommandeSVC(id, new Set())),
  baseUrl: (id) => `/commandes/${encodeURIComponent(id)}/creation-snapshot`,
});

export const getCommandeCreationSnapshot = commandeCreationSnapshotHandlers.metadata;
export const previewCommandeCreationSnapshot = commandeCreationSnapshotHandlers.preview;
export const downloadCommandeCreationSnapshot = commandeCreationSnapshotHandlers.download;
export const printCommandeCreationSnapshot = commandeCreationSnapshotHandlers.printIntent;

function buildAudit(req: Request) {
  return {
    user_id: getUserId(req),
    user_role: typeof req.user?.role === "string" ? req.user.role : null,
    ip: null,
    user_agent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    device_type: null,
    os: null,
    browser: null,
    path: typeof req.originalUrl === "string" ? req.originalUrl : null,
    page_key: "commandes",
    client_session_id: null,
  };
}

function getRequiredIdempotencyKey(req: Request): string {
  const value = req.header("Idempotency-Key")?.trim();
  if (!value || value.length < 8 || value.length > 160) {
    throw new HttpError(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "Une clé de création valide est requise. Réessayez depuis le formulaire."
    );
  }
  return value;
}

export const createQuickTechnicalPiece: RequestHandler = async (req, res, next) => {
  try {
    const parsed = createQuickTechnicalPieceBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Informations invalides." });
      return;
    }
    const out = await createQuickTechnicalPieceSVC(
      parsed.data,
      buildAudit(req),
      getRequiredIdempotencyKey(req)
    );
    res.status(201).json(out);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/commandes (multipart)
export const createCommande: RequestHandler = async (req, res, next) => {
  try {
    const payload = getParsedCommandeBody(req);
    if (!payload) {
      res.status(400).json({ error: "payload manquant" });
      return;
    }

    const access=await companyRuntimeService.access(req.user!);
    if(!access && companyRuntimeConfiguration().enabled) throw new HttpError(403,"COMPANY_CONTEXT_REQUIRED","Le contexte entreprise est requis.");
    const commercial=access?.context.profile==="COMMERCIAL";
    if(commercial&&!access.context.module_keys.includes("commandes-fournisseurs")) throw new HttpError(403,"INTERCOMPANY_PURCHASE_MODULE_REQUIRED","Le module commandes fournisseurs est requis.");
    if(!commercial&&payload.fulfilment_mode==="SUPPLIER_DROPSHIP") throw new HttpError(403,"INTERCOMPANY_DROPSHIP_PROFILE_DENIED","Ce profil ne peut pas demander une livraison fournisseur directe.");
    const resolved={...payload,fulfilment_mode:commercial?"SUPPLIER_DROPSHIP":"STANDARD"} as typeof payload;
    const documents = getUploadedDocuments(req);
    const out = await createCommandeSVC(resolved, documents, getUserId(req));
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

// PATCH /api/v1/commandes/:id (multipart)
export const updateCommande: RequestHandler = async (req, res, next) => {
  try {
    const payload = getParsedCommandeBody(req);
    if (!payload) {
      res.status(400).json({ error: "payload manquant" });
      return;
    }

    const documents = getUploadedDocuments(req);
    const out = await updateCommandeSVC(routeParam(req, "id"), payload, documents, getUserId(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes
export const listCommandes: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listCommandesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listCommandesSVC(parsed.data);
    res.json(parsed.data.statuts ? { ...out, applied_statuts: parsed.data.statuts } : out);
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes/:id
export const getCommande: RequestHandler = async (req, res, next) => {
  try {
    const includes = parseIncludeSet(req);
    const out = await getCommandeSVC(routeParam(req, "id"), includes);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ ...out, ...await recordHistory(req,"commande_client",routeParam(req, "id")) });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes/:id/workflow
export const getCommandeWorkflow: RequestHandler = async (req, res, next) => {
  try {
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    if (userId === null) throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
    const out = await getCommandeWorkflowSVC(routeParam(req, "id"), userId, req.user?.role);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

// PATCH /api/v1/commandes/:id/workflow/checkpoints/:checkpointCode
export const updateCommandeWorkflowCheckpoint: RequestHandler = async (req, res, next) => {
  try {
    const parsed = updateCommandeWorkflowCheckpointBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await updateCommandeWorkflowCheckpointSVC(
      routeParam(req, "id"),
      routeParam(req, "checkpointCode"),
      parsed.data,
      userId,
      typeof req.user?.role === "string" ? req.user.role : null
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json({ ok: true, ...out });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/workflow/actions
export const runCommandeWorkflowAction: RequestHandler = async (req, res, next) => {
  try {
    const parsed = runCommandeWorkflowActionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await runCommandeWorkflowActionSVC(
      routeParam(req, "id"),
      parsed.data,
      userId,
      typeof req.user?.role === "string" ? req.user.role : null
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json({ ok: true, workflow: out.workflow, idempotent_replay: out.idempotent_replay });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/v1/commandes/:id
export const deleteCommande: RequestHandler = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (typeof userId !== "number") throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
    const ok = await deleteCommandeSVC(
      routeParam(req, "id"),
      userId,
      typeof req.user?.role === "string" ? req.user.role : null
    );
    if (!ok) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/generate-affaires
export const generateAffairesFromOrder: RequestHandler = async (req, res, next) => {
  try {
    const parsed = generateAffairesV3Schema.safeParse({ params: req.params, body: req.body, query: req.query });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }

    const out = await generateAffairesFromOrderSVC(routeParam(req, "id"), parsed.data.body, buildAudit(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/analyze-stock
export const analyzeCommandeStock: RequestHandler = async (req, res, next) => {
  try {
    const out = await analyzeCommandeStockSVC(routeParam(req, "id"), buildAudit(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes/:id/stock-receipts
// Read-only aggregation: it intentionally exposes only output lots already
// persisted by OF receipts and active reservation quantities.
export const getCommandeStockReceipts: RequestHandler = async (req, res, next) => {
  try {
    getUserId(req);
    const out = await getCommandeStockReceiptsSVC(routeParam(req, "id"));
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/generate-affaires/confirm
export const confirmGenerateAffaires: RequestHandler = async (req, res, next) => {
  try {
    const parsed = confirmGenerateAffairesSchema.safeParse({ params: req.params, body: req.body, query: req.query });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }

    const out = await confirmGenerateAffairesSVC(routeParam(req, "id"), parsed.data.body);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/affaires/preview
export const previewAffairesFromCommande: RequestHandler = async (req, res, next) => {
  try {
    const out = await previewAffairesFromCommandeSVC(routeParam(req, "id"));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/affaires/generate
export const generateAffairesFromCommande: RequestHandler = async (req, res, next) => {
  try {
    const parsed = generateAffairesSchema.safeParse({ params: req.params, body: req.body, query: req.query });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }

    const out = await generateAffairesFromCommandeSVC(routeParam(req, "id"), parsed.data.body);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/duplicate
export const duplicateCommande: RequestHandler = async (req, res, next) => {
  try {
    const out = await duplicateCommandeSVC(routeParam(req, "id"));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

function coerceBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "1" || v === "yes" || v === "y";
  }
  return false;
}

// GET /api/v1/commandes/:id/releases
export const listCadreReleases: RequestHandler = async (req, res, next) => {
  try {
    const includeLines = coerceBool((req.query as { includeLines?: unknown } | undefined)?.includeLines);
    const out = await listCadreReleasesSVC(routeParam(req, "id"), { includeLines });
    res.json(out);
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes/:id/releases/:releaseId
export const getCadreRelease: RequestHandler = async (req, res, next) => {
  try {
    const parsed = releaseIdParamSchema.safeParse({ params: req.params });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const out = await getCadreReleaseSVC(routeParam(req, "id"), routeParam(req, "releaseId"));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/releases
export const createCadreRelease: RequestHandler = async (req, res, next) => {
  try {
    const body = createCadreReleaseBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await createCadreReleaseSVC(routeParam(req, "id"), body.data, userId);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

// PATCH /api/v1/commandes/:id/releases/:releaseId
export const updateCadreRelease: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const body = updateCadreReleaseBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    if (Object.keys(body.data).length === 0) {
      res.status(400).json({ error: "No fields to update" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await updateCadreReleaseSVC(routeParam(req, "id"), routeParam(req, "releaseId"), body.data, userId);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/releases/:releaseId/status
export const updateCadreReleaseStatus: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }

    const parsed = z
      .object({ statut: cadreReleaseStatusSchema, notes: z.string().max(20000).optional().nullable() })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await updateCadreReleaseStatusSVC(routeParam(req, "id"), routeParam(req, "releaseId"), parsed.data.statut, userId, {
      notes: parsed.data.notes ?? null,
    });
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json({ ok: true, ...out });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/v1/commandes/:id/releases/:releaseId
export const cancelCadreRelease: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await cancelCadreReleaseSVC(routeParam(req, "id"), routeParam(req, "releaseId"), userId);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json({ ok: true, ...out });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/commandes/:id/releases/:releaseId/lines
export const addCadreReleaseLine: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const body = createCadreReleaseLineBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await addCadreReleaseLineSVC(routeParam(req, "id"), routeParam(req, "releaseId"), body.data, userId);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

// PATCH /api/v1/commandes/:id/releases/:releaseId/lines/:lineId
export const updateCadreReleaseLine: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseLineIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const body = updateCadreReleaseLineBodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    if (Object.keys(body.data).length === 0) {
      res.status(400).json({ error: "No fields to update" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const out = await updateCadreReleaseLineSVC(
      routeParam(req, "id"),
      routeParam(req, "releaseId"),
      routeParam(req, "lineId"),
      body.data,
      userId
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

// DELETE /api/v1/commandes/:id/releases/:releaseId/lines/:lineId
export const deleteCadreReleaseLine: RequestHandler = async (req, res, next) => {
  try {
    const paramsParsed = releaseLineIdParamSchema.safeParse({ params: req.params });
    if (!paramsParsed.success) {
      res.status(400).json({ error: paramsParsed.error.issues?.[0]?.message ?? "Invalid request" });
      return;
    }
    const userId = typeof req.user?.id === "number" ? req.user.id : null;
    const ok = await deleteCadreReleaseLineSVC(
      routeParam(req, "id"),
      routeParam(req, "releaseId"),
      routeParam(req, "lineId"),
      userId
    );
    if (!ok) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/commandes/:id/documents/:docId/file
export const getCommandeDocumentFile: RequestHandler = async (req, res, next) => {
  try {
    const id = routeParam(req, "id");
    const docId = routeParam(req, "docId");
    const doc = await getCommandeDocumentFileMetaSVC(id, docId);
    if (!doc) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const baseDir = getDocumentStoragePath();
    const absPath = path.resolve(baseDir, `${doc.id}${safeExtFromName(doc.document_name)}`);
    const rawDownload = (req.query as { download?: unknown } | undefined)?.download;
    const download = rawDownload === true || rawDownload === "true" || rawDownload === "1" || rawDownload === 1;
    await sendSecureStoredFile(res, {
      filePath: absPath,
      allowedRoots: [baseDir],
      filename: doc.document_name,
      mimeType: resolveMimeType(doc.type),
      download,
    });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
      next(new HttpError(404, "FILE_NOT_FOUND", "File not found"));
      return;
    }
    next(err);
  }
};
