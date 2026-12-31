import { recordHistory } from "../../../shared/provenance/record-history";
import { canDeletePieceTechnique } from "../../pieces-techniques/pieces-techniques.permissions";
import type { Request, RequestHandler, Response } from "express";
import { articleReconfigurationSchema } from "../validators/article-reconfiguration.validators";
import { articleReconfigurationImpact, reconfigureArticle } from "../services/article-reconfiguration.service";
import { requestHasGrantedAccountModuleAccess } from "../../access-control/context/account-module-access.context";

import { previewArticleCode } from "../../../shared/codes/code-generator.service";
import { createCreationSnapshotHandlers } from "../../../shared/authoritative-documents/creation-snapshot-http";
import { getDocumentStoragePath, resolveCerpStoragePath } from "../../../utils/cerpStorage";
import { HttpError } from "../../../utils/httpError";
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download";
import {
  createInventorySessionSchema,
  createArticleSchema,
  createArticleFamilySchema,
  createMatiereEtatSchema,
  createMatiereNuanceSchema,
  createMatiereSousEtatSchema,
  matiereReferentialIdParamSchema,
  updateMatiereNuanceSchema,
  updateMatiereEtatSchema,
  updateMatiereSousEtatSchema,
  createEmplacementSchema,
  createLotSchema,
  createLotGenealogySchema,
  createMagasinSchema,
  createMovementSchema,
  compensateMovementSchema,
  postMovementSchema,
  docIdParamSchema,
  emplacementIdParamSchema,
  idParamSchema,
  listAnalyticsQuerySchema,
  listStockAlertsQuerySchema,
  listInventorySessionsQuerySchema,
  listArticlesQuerySchema,
  listAvailableArticleLotsQuerySchema,
  similarArticlesQuerySchema,
  listArticleFamiliesQuerySchema,
  listMatiereEtatsQuerySchema,
  listMatiereNuancesQuerySchema,
  previewMaterialArticleCodeSchema,
  listMatiereSousEtatsQuerySchema,
  listBalancesQuerySchema,
  listEmplacementsQuerySchema,
  listLotsQuerySchema,
  listMagasinsQuerySchema,
  listMovementsQuerySchema,
  magasinIdParamSchema,
  upsertInventoryLineSchema,
  inventorySessionActionSchema,
  cancelInventorySessionSchema,
  updateArticleSchema,
  validateArticleSchema,
  archiveArticleSchema,
  reactivateArticleSchema,
  listArticleVersionsQuerySchema,
  listArticleWhereUsedQuerySchema,
  articleDocumentMetadataSchema,
  updateEmplacementSchema,
  updateLotSchema,
  updateLotQualitySchema,
  updateMagasinSchema,
  historicalImportSchema,
  listConsolidatedInventoryQuerySchema,
  type CreateInventorySessionBodyDTO,
  type CreateArticleBodyDTO,
  type CreateArticleFamilyBodyDTO,
  type CreateMatiereEtatBodyDTO,
  type CreateMatiereNuanceBodyDTO,
  type PreviewMaterialArticleCodeBodyDTO,
  type CreateMatiereSousEtatBodyDTO,
  type UpdateMatiereNuanceBodyDTO,
  type UpdateMatiereEtatBodyDTO,
  type UpdateMatiereSousEtatBodyDTO,
  type CreateEmplacementBodyDTO,
  type CreateLotBodyDTO,
  type CreateLotGenealogyBodyDTO,
  type CreateMagasinBodyDTO,
  type CreateMovementBodyDTO,
  type CompensateMovementBodyDTO,
  type PostMovementBodyDTO,
  type ListAnalyticsQueryDTO,
  type ListBalancesQueryDTO,
  type ListMatiereEtatsQueryDTO,
  type ListMatiereNuancesQueryDTO,
  type ListMatiereSousEtatsQueryDTO,
  type UpdateArticleBodyDTO,
  type ValidateArticleBodyDTO,
  type ArchiveArticleBodyDTO,
  type ReactivateArticleBodyDTO,
  type UpdateEmplacementBodyDTO,
  type UpdateLotBodyDTO,
  type UpdateLotQualityBodyDTO,
  type UpdateMagasinBodyDTO,
  type UpsertInventoryLineBodyDTO,
  type InventorySessionActionBodyDTO,
  type CancelInventorySessionBodyDTO,
  type HistoricalImportBodyDTO,
  type ListConsolidatedInventoryQueryDTO,
} from "../validators/stock.validators";
import type { AuditContext } from "../repository/stock.repository";
import {
  closeStockInventorySessionSVC,
  startStockInventorySessionSVC,
  approveStockInventorySessionSVC,
  cancelStockInventorySessionSVC,
  createStockInventorySessionSVC,
  createStockArticleFamilySVC,
  getStockInventorySessionSVC,
  getStockAnalyticsSVC,
  listStockAlertsSVC,
  listStockInventorySessionLinesSVC,
  listStockInventorySessionsSVC,
  upsertStockInventorySessionLineSVC,
  attachStockArticleDocumentsSVC,
  attachStockMovementDocumentsSVC,
  cancelStockMovementSVC,
  createStockArticleSVC,
  createStockEmplacementSVC,
  createStockLotSVC,
  createStockLotGenealogySVC,
  createStockMagasinSVC,
  createStockMovementSVC,
  previewStockMovementSVC,
  compensateStockMovementSVC,
  previewStockMovementCompensationSVC,
  getStockArticleDocumentForDownloadSVC,
  getStockArticleSVC,
  getStockArticlesKpisSVC,
  getStockArticleMaterialFacetsSVC,
  listStockArticleCategoriesSVC,
  listStockUnitsSVC,
  listStockArticleFamiliesSVC,
  listStockMatiereEtatsSVC,
  listStockMatiereNuancesSVC,
  previewMaterialArticleCodeSVC,
  listStockMatiereSousEtatsSVC,
  getStockLotSVC,
  getStockLotGenealogySVC,
  getStockMagasinSVC,
  getStockMagasinsKpisSVC,
  getStockMovementDocumentForDownloadSVC,
  getStockMovementSVC,
  listStockArticleDocumentsSVC,
  listStockArticlesSVC,
  listAvailableArticleLotsSVC,
  exportStockArticlesSVC,
  findSimilarStockArticlesSVC,
  listStockBalancesSVC,
  listStockEmplacementsSVC,
  listStockLotsSVC,
  listStockMagasinsSVC,
  listStockMovementDocumentsSVC,
  listStockMovementsSVC,
  postStockMovementSVC,
  removeStockArticleDocumentSVC,
  removeStockMovementDocumentSVC,
  updateStockArticleSVC,
  validateStockArticleSVC,
  archiveStockArticleSVC,
  reactivateStockArticleSVC,
  listStockArticleVersionsSVC,
  listStockArticleWhereUsedSVC,
  updateStockEmplacementSVC,
  updateStockLotSVC,
  updateStockLotQualitySVC,
  updateStockMagasinSVC,
  deactivateStockMagasinSVC,
  activateStockMagasinSVC,
  createStockMatiereEtatSVC,
  createStockMatiereNuanceSVC,
  createStockMatiereSousEtatSVC,
  updateStockMatiereNuanceSVC,
  updateStockMatiereEtatSVC,
  updateStockMatiereSousEtatSVC,
  createHistoricalImportSVC,
  listConsolidatedInventorySVC,
} from "../services/stock.service";
import { roleHasStockCapability } from "../domain/stock-rbac";
import { canArchiveStockArticles, canViewArticleCosts } from "../stock-article.permissions";
import { removeTemporaryArticleDocuments, validateArticleDocuments } from "../services/article-document-validation";
import { UploadDestinationCleanupError } from "../../../shared/uploads/secure-upload";

const stockArticleCreationSnapshotHandlers = createCreationSnapshotHandlers({
  entityType: "stock-article",
  documentKind: "STOCK_ARTICLE_CREATION_SNAPSHOT",
  parseEntityId: (req) => idParamSchema.parse({ params: req.params }).params.id,
  // Only the article root establishes archive visibility. Lots, movements and
  // inventory sessions intentionally never receive creation-snapshot PDFs.
  canReadEntity: async (id) => Boolean(await getStockArticleSVC(id, false)),
  baseUrl: (id) => `/stock/articles/${encodeURIComponent(id)}/creation-snapshot`,
});

export const getStockArticleCreationSnapshot = stockArticleCreationSnapshotHandlers.metadata;
export const previewStockArticleCreationSnapshot = stockArticleCreationSnapshotHandlers.preview;
export const downloadStockArticleCreationSnapshot = stockArticleCreationSnapshotHandlers.download;
export const printStockArticleCreationSnapshot = stockArticleCreationSnapshotHandlers.printIntent;

export const listStockInventorySessions: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listInventorySessionsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockInventorySessionsSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listConsolidatedInventory: RequestHandler = async (req, res, next) => {
  try {
    const filters: ListConsolidatedInventoryQueryDTO = listConsolidatedInventoryQuerySchema.parse(req.query);
    res.json(await listConsolidatedInventorySVC(filters));
  } catch (err) {
    next(err);
  }
};

export const createHistoricalImport: RequestHandler = async (req, res, next) => {
  try {
    const body: HistoricalImportBodyDTO = historicalImportSchema.parse({ body: req.body }).body;
    const out = await createHistoricalImportSVC(body, buildAuditContext(req), getRequiredIdempotencyKey(req));
    res.status(out.replayed ? 200 : 201).json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateInventorySessionBodyDTO = createInventorySessionSchema.parse({ body: req.body }).body;
    const out = await createStockInventorySessionSVC(body, audit, getRequiredIdempotencyKey(req));
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockInventorySessionSVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ ...out, ...await recordHistory(req,"stock_inventory_sessions",id) });
  } catch (err) {
    next(err);
  }
};

export const listStockInventorySessionLines: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await listStockInventorySessionLinesSVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const upsertStockInventorySessionLine: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: UpsertInventoryLineBodyDTO = upsertInventoryLineSchema.parse({ body: req.body }).body;
    const out = await upsertStockInventorySessionLineSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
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

export const closeStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: InventorySessionActionBodyDTO = inventorySessionActionSchema.parse({
      body: req.body,
    }).body;
    const out = await closeStockInventorySessionSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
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

export function buildAuditContext(req: Request): AuditContext {
  const user = req.user;
  if (!user) throw new HttpError(401, "UNAUTHORIZED", "Authentication required");

  const forwardedFor = req.headers["x-forwarded-for"];
  const ipFromHeader = typeof forwardedFor === "string" ? forwardedFor.split(",")[0]?.trim() : null;
  const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null;
  const pageKey = typeof req.headers["x-page-key"] === "string" ? req.headers["x-page-key"] : null;
  const clientSessionId =
    typeof req.headers["x-client-session-id"] === "string"
      ? req.headers["x-client-session-id"]
      : typeof req.headers["x-session-id"] === "string"
        ? req.headers["x-session-id"]
        : null;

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
  };
}

function isMulterFile(value: unknown): value is Express.Multer.File {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { path?: unknown; originalname?: unknown; mimetype?: unknown; size?: unknown };
  return typeof v.path === "string" && typeof v.originalname === "string" && typeof v.mimetype === "string" && typeof v.size === "number";
}

function getMulterFiles(req: Request): Express.Multer.File[] {
  const files = (req as Request & { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  return files.filter(isMulterFile);
}

function getRequiredIdempotencyKey(req: Request): string {
  const value = req.headers["idempotency-key"];
  if (typeof value !== "string" || value.trim().length < 8 || value.trim().length > 200) {
    throw new HttpError(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required (8 to 200 characters).");
  }
  return value.trim();
}

function includeArticleCosts(req: Request): boolean {
  return canViewArticleCosts(req.user?.role);
}

function checkPurchasePriceWrite(req: Request, value: number | null | undefined) {
  if (value !== undefined && !includeArticleCosts(req)) {
    throw new HttpError(403, "ARTICLE_COST_REQUIRED", "Demandez aux achats de renseigner le prix de référence.");
  }
}

async function sendDocumentFile(
  req: Request,
  res: Response,
  doc: { storage_path: string; mime_type: string; original_name: string }
) {
  const baseDir = getDocumentStoragePath("stock");
  const absPath = resolveCerpStoragePath(doc.storage_path, baseDir);
  const rawDownload = (req.query as { download?: unknown } | undefined)?.download;
  const download = rawDownload === true || rawDownload === "true" || rawDownload === "1" || rawDownload === 1;
  await sendSecureStoredFile(res, {
    filePath: absPath,
    allowedRoots: [baseDir],
    filename: doc.original_name,
    mimeType: doc.mime_type,
    download,
  });
}

export const listStockArticles: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listArticlesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockArticlesSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const formulaSafe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

export const exportStockArticles: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listArticlesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await exportStockArticlesSVC(parsed.data);
    const headers = [
      "Code",
      "Désignation",
      "Profil matière",
      "Catégorie",
      "Statut",
      "Unité",
      "Stock disponible",
      "Stock réservé",
      "Gestion par lot",
      "Actif",
    ];
    const lines = out.items.map((item) => [
      item.code,
      item.designation,
      item.family_code,
      item.article_category,
      item.status,
      item.unite,
      item.qty_available,
      item.qty_reserved,
      item.lot_tracking ? "Oui" : "Non",
      item.is_active ? "Oui" : "Non",
    ].map(csvCell).join(";"));
    const metadata = out.truncated
      ? `\r\n${csvCell("Export limité à 10 000 lignes")};${csvCell(`${out.total} articles correspondent aux filtres`)}`
      : "";

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="articles-stock.csv"');
    res.send(`\uFEFF${headers.map(csvCell).join(";")}\r\n${lines.join("\r\n")}${metadata}`);
  } catch (err) {
    next(err);
  }
};

/**
 * #226 — « Existe-t-il déjà un article comme celui-ci ? » posée AVANT création.
 * Lecture pure : `requireStockCapability("read")` suffit, et aucune écriture
 * n'est émise.
 */
export const listSimilarStockArticles: RequestHandler = async (req, res, next) => {
  try {
    const parsed = similarArticlesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const items = await findSimilarStockArticlesSVC(parsed.data);
    res.json({ items, total: items.length });
  } catch (err) {
    next(err);
  }
};

export const listStockArticleCategories: RequestHandler = async (_req, res, next) => {
  try {
    const out = await listStockArticleCategoriesSVC();
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const listStockUnits: RequestHandler = async (_req, res, next) => {
  try {
    const out = await listStockUnitsSVC();
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const listStockArticleFamilies: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listArticleFamiliesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockArticleFamiliesSVC(parsed.data);
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

/**
 * #164 — Aperçu SERVEUR de la référence matière.
 *
 * POST parce que la configuration matière est un objet, pas une chaîne de
 * requête. La réponse porte `authoritative: true` : contrairement à
 * `/articles/code-preview`, cette valeur EST celle qui sera enregistrée.
 */
export const previewMaterialArticleCode: RequestHandler = async (req, res, next) => {
  try {
    const body: PreviewMaterialArticleCodeBodyDTO = previewMaterialArticleCodeSchema.parse({ body: req.body }).body;
    const out = await previewMaterialArticleCodeSVC(body);
    res.json({ ...out, authoritative: true, source: "server-generator" });
  } catch (err) {
    next(err);
  }
};

export const listStockMatiereNuances: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listMatiereNuancesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockMatiereNuancesSVC(parsed.data as ListMatiereNuancesQueryDTO);
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const createStockMatiereNuance: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateMatiereNuanceBodyDTO = createMatiereNuanceSchema.parse({ body: req.body }).body;
    const out = await createStockMatiereNuanceSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockMatiereReferentialCapabilities: RequestHandler = (req, res) => {
  // The route is authenticated by the stock router; this deliberately does not
  // convey any general Stock capability.
  res.json({ read: true, write: true });
};

export const updateStockMatiereNuance: RequestHandler = async (req, res, next) => {
  try {
    const { id } = matiereReferentialIdParamSchema.parse({ params: req.params }).params;
    const parsed = updateMatiereNuanceSchema.safeParse({ body: req.body });
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }); return; }
    const body: UpdateMatiereNuanceBodyDTO = parsed.data.body;
    const out = await updateStockMatiereNuanceSVC(id, body, buildAuditContext(req));
    if (!out) { res.status(404).json({ error: "Not found" }); return; }
    res.json(out);
  } catch (err) { next(err); }
};

export const listStockMatiereEtats: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listMatiereEtatsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockMatiereEtatsSVC(parsed.data as ListMatiereEtatsQueryDTO);
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const createStockMatiereEtat: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateMatiereEtatBodyDTO = createMatiereEtatSchema.parse({ body: req.body }).body;
    const out = await createStockMatiereEtatSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockMatiereEtat: RequestHandler = async (req, res, next) => {
  try {
    const { id } = matiereReferentialIdParamSchema.parse({ params: req.params }).params;
    const parsed = updateMatiereEtatSchema.safeParse({ body: req.body });
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }); return; }
    const body: UpdateMatiereEtatBodyDTO = parsed.data.body;
    const out = await updateStockMatiereEtatSVC(id, body, buildAuditContext(req));
    if (!out) { res.status(404).json({ error: "Not found" }); return; }
    res.json(out);
  } catch (err) { next(err); }
};

export const listStockMatiereSousEtats: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listMatiereSousEtatsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockMatiereSousEtatsSVC(parsed.data as ListMatiereSousEtatsQueryDTO);
    res.json({ items: out, total: out.length });
  } catch (err) {
    next(err);
  }
};

export const createStockMatiereSousEtat: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateMatiereSousEtatBodyDTO = createMatiereSousEtatSchema.parse({ body: req.body }).body;
    const out = await createStockMatiereSousEtatSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockMatiereSousEtat: RequestHandler = async (req, res, next) => {
  try {
    const { id } = matiereReferentialIdParamSchema.parse({ params: req.params }).params;
    const parsed = updateMatiereSousEtatSchema.safeParse({ body: req.body });
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }); return; }
    const body: UpdateMatiereSousEtatBodyDTO = parsed.data.body;
    const out = await updateStockMatiereSousEtatSVC(id, body, buildAuditContext(req));
    if (!out) { res.status(404).json({ error: "Not found" }); return; }
    res.json(out);
  } catch (err) { next(err); }
};

export const createStockArticleFamily: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateArticleFamilyBodyDTO = createArticleFamilySchema.parse({ body: req.body }).body;
    const out = await createStockArticleFamilySVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockAlerts: RequestHandler = async (req, res, next) => {
  try {
    const filters = listStockAlertsQuerySchema.parse(req.query);
    res.set("Cache-Control", "no-store");
    res.json(await listStockAlertsSVC(filters));
  } catch (err) {
    next(err);
  }
};

export const getStockAnalytics: RequestHandler = async (req, res, next) => {
  try {
    const filters: ListAnalyticsQueryDTO = listAnalyticsQuerySchema.parse(req.query);
    const out = await getStockAnalyticsSVC(filters);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockArticleMaterialFacets: RequestHandler = async (_req, res, next) => {
  try {
    res.json(await getStockArticleMaterialFacetsSVC());
  } catch (err) {
    next(err);
  }
};

export const getStockArticlesKpis: RequestHandler = async (_req, res, next) => {
  try {
    const out = await getStockArticlesKpisSVC();
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockArticleSVC(id, includeArticleCosts(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listAvailableStockArticleLots: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listAvailableArticleLotsQuerySchema.safeParse({ params: req.params, query: req.query });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listAvailableArticleLotsSVC(parsed.data.params.id, parsed.data.query);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateArticleBodyDTO = createArticleSchema.parse({ body: req.body }).body;
    checkPurchasePriceWrite(req,body.purchase_price_reference);
    const out = await createStockArticleSVC(body, audit, getRequiredIdempotencyKey(req), includeArticleCosts(req));
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const getArticleReconfigurationImpact: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await articleReconfigurationImpact(id,
      requestHasGrantedAccountModuleAccess(req) || canArchiveStockArticles(req.user));
    if (!out) throw new HttpError(404, "NOT_FOUND", "Article introuvable.");
    res.set("Cache-Control", "private, no-store").json(out);
  } catch (error) { next(error); }
};

export const reconfigureStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body = articleReconfigurationSchema.parse(req.body);
    checkPurchasePriceWrite(req,body.article?.purchase_price_reference);
    const out = await reconfigureArticle(id, body, buildAuditContext(req),
      { role: req.user?.role ?? null }, getRequiredIdempotencyKey(req), includeArticleCosts(req));
    if (!out) throw new HttpError(404, "NOT_FOUND", "Article introuvable.");
    res.status(201).json(out);
  } catch (error) { next(error); }
};

export const previewStockArticleCode: RequestHandler = async (req, res, next) => {
  try {
    const familyCode = typeof req.query.family_code === "string" ? req.query.family_code : "";
    if (!familyCode.trim()) {
      throw new HttpError(400, "ARTICLE_FAMILY_REQUIRED", "Article family is required to preview the code.");
    }
    res.json({ code: previewArticleCode(familyCode), authoritative: false, source: "server-preview" });
  } catch (err) {
    next(err);
  }
};

export const updateStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: UpdateArticleBodyDTO = updateArticleSchema.parse({ body: req.body }).body;
    checkPurchasePriceWrite(req,body.purchase_price_reference);
    const out = await updateStockArticleSVC(id, body, audit, includeArticleCosts(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const validateStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: ValidateArticleBodyDTO = validateArticleSchema.parse({ body: req.body }).body;
    const out = await validateStockArticleSVC(id, body, audit, includeArticleCosts(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const archiveStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: ArchiveArticleBodyDTO = archiveArticleSchema.parse({ body: req.body }).body;
    if (body.archive_piece_id && !canDeletePieceTechnique(req.user)) {
      throw new HttpError(403, "PIECE_ARCHIVE_FORBIDDEN", "Le droit d’archiver la pièce technique est requis.");
    }
    const out = await archiveStockArticleSVC(id, body, audit, includeArticleCosts(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const reactivateStockArticle: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: ReactivateArticleBodyDTO = reactivateArticleSchema.parse({ body: req.body }).body;
    if (body.undo && !canDeletePieceTechnique(req.user)) {
      throw new HttpError(403, "PIECE_ARCHIVE_FORBIDDEN", "Le droit d’archiver la pièce technique est requis.");
    }
    const out = await reactivateStockArticleSVC(id, body, audit, includeArticleCosts(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockArticleVersions: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const filters = listArticleVersionsQuerySchema.parse(req.query);
    const out = await listStockArticleVersionsSVC(id, filters);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockArticleWhereUsed: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const filters = listArticleWhereUsedQuerySchema.parse(req.query);
    const out = await listStockArticleWhereUsedSVC(id, filters);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockMagasins: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listMagasinsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockMagasinsSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockMagasinsKpis: RequestHandler = async (req, res, next) => {
  try {
    const out = await getStockMagasinsKpisSVC();
    const can_manage = requestHasGrantedAccountModuleAccess(req) || roleHasStockCapability(req.user?.role, "referential_manage");
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ...out, can_manage });
  } catch (err) {
    next(err);
  }
};

export const getStockMagasin: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockMagasinSVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockMagasin: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateMagasinBodyDTO = createMagasinSchema.parse({ body: req.body }).body;
    const out = await createStockMagasinSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockMagasin: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: UpdateMagasinBodyDTO = updateMagasinSchema.parse({ body: req.body }).body;
    const out = await updateStockMagasinSVC(id, body, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const deactivateStockMagasin: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await deactivateStockMagasinSVC(id, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const activateStockMagasin: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await activateStockMagasinSVC(id, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockEmplacements: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listEmplacementsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockEmplacementsSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockEmplacement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { magasinId } = magasinIdParamSchema.parse({ params: req.params }).params;
    const body: CreateEmplacementBodyDTO = createEmplacementSchema.parse({ body: req.body }).body;
    const out = await createStockEmplacementSVC(magasinId, body, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockEmplacement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = emplacementIdParamSchema.parse({ params: req.params }).params;
    const body: UpdateEmplacementBodyDTO = updateEmplacementSchema.parse({ body: req.body }).body;
    const out = await updateStockEmplacementSVC(id, body, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockLots: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listLotsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockLotsSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockLot: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockLotSVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockLot: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateLotBodyDTO = createLotSchema.parse({ body: req.body }).body;
    const out = await createStockLotSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockLot: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: UpdateLotBodyDTO = updateLotSchema.parse({ body: req.body }).body;
    const out = await updateStockLotSVC(id, body, audit);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const updateStockLotQuality: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: UpdateLotQualityBodyDTO = updateLotQualitySchema.parse({ body: req.body }).body;
    const out = await updateStockLotQualitySVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const startStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: InventorySessionActionBodyDTO = inventorySessionActionSchema.parse({
      body: req.body,
    }).body;
    const out = await startStockInventorySessionSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const approveStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: InventorySessionActionBodyDTO = inventorySessionActionSchema.parse({
      body: req.body,
    }).body;
    const out = await approveStockInventorySessionSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const cancelStockInventorySession: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: CancelInventorySessionBodyDTO = cancelInventorySessionSchema.parse({
      body: req.body,
    }).body;
    const out = await cancelStockInventorySessionSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockLotGenealogy: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockLotGenealogySVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const createStockLotGenealogy: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const body: CreateLotGenealogyBodyDTO = createLotGenealogySchema.parse({ body: req.body }).body;
    const out = await createStockLotGenealogySVC(
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockBalances: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listBalancesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const filters: ListBalancesQueryDTO = parsed.data;
    const out = await listStockBalancesSVC(filters);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockMovements: RequestHandler = async (req, res, next) => {
  try {
    const parsed = listMovementsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues?.[0]?.message ?? "Invalid query" });
      return;
    }
    const out = await listStockMovementsSVC(parsed.data);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const getStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await getStockMovementSVC(id);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ ...out, ...await recordHistory(req,"stock_movements",id) });
  } catch (err) {
    next(err);
  }
};

export const createStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const parsedBody: CreateMovementBodyDTO = createMovementSchema.parse({ body: req.body }).body;
    const body: CreateMovementBodyDTO = {
      ...parsedBody,
      idempotency_key: getRequiredIdempotencyKey(req),
    };
    const out = await createStockMovementSVC(body, audit);
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const previewStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const body: CreateMovementBodyDTO = createMovementSchema.parse({ body: req.body }).body;
    const out = await previewStockMovementSVC(body);
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const previewStockMovementCompensation: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: CompensateMovementBodyDTO = compensateMovementSchema.parse({ body: req.body }).body;
    const out = await previewStockMovementCompensationSVC(id, body);
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const compensateStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: CompensateMovementBodyDTO = compensateMovementSchema.parse({ body: req.body }).body;
    const out = await compensateStockMovementSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
    );
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const postStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const body: PostMovementBodyDTO = postMovementSchema.parse({ body: req.body }).body;
    if (
      body.negative_stock_override &&
      !requestHasGrantedAccountModuleAccess(req) &&
      !roleHasStockCapability(req.user?.role, "negative_stock_override")
    ) {
      throw new HttpError(
        403,
        "NEGATIVE_STOCK_OVERRIDE_FORBIDDEN",
        "Negative-stock override capability is required"
      );
    }
    const out = await postStockMovementSVC(
      id,
      body,
      audit,
      getRequiredIdempotencyKey(req)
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

export const cancelStockMovement: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await cancelStockMovementSVC(id, audit, getRequiredIdempotencyKey(req));
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
};

export const listStockArticleDocuments: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await listStockArticleDocumentsSVC(id);
    if (out === null) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const attachStockArticleDocuments: RequestHandler = async (req, res, next) => {
  const files = getMulterFiles(req);
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    await validateArticleDocuments(files);
    const metadata = articleDocumentMetadataSchema.parse({ body: req.body }).body;
    const out = await attachStockArticleDocumentsSVC(id, files, metadata, audit);
    if (out === null) {
      await removeTemporaryArticleDocuments(files);
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(201).json(out);
  } catch (err) {
    if (err instanceof UploadDestinationCleanupError) {
      next(err);
      return;
    }
    try {
      await removeTemporaryArticleDocuments(files);
    } catch (cleanupError) {
      next(cleanupError);
      return;
    }
    next(err);
  }
};

export const removeStockArticleDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params;
    const out = await removeStockArticleDocumentSVC(id, docId, audit);
    if (out === null) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

export const downloadStockArticleDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params;
    const doc = await getStockArticleDocumentForDownloadSVC(id, docId, audit);
    if (!doc) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    await sendDocumentFile(req, res, doc);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
      next(new HttpError(404, "FILE_NOT_FOUND", "File not found"));
      return;
    }
    next(err);
  }
};

export const listStockMovementDocuments: RequestHandler = async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const out = await listStockMovementDocumentsSVC(id);
    if (out === null) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
};

export const attachStockMovementDocuments: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id } = idParamSchema.parse({ params: req.params }).params;
    const files = getMulterFiles(req);
    const out = await attachStockMovementDocumentsSVC(id, files, audit);
    if (out === null) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
};

export const removeStockMovementDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params;
    const out = await removeStockMovementDocumentSVC(id, docId, audit);
    if (out === null) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!out) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

export const downloadStockMovementDocument: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const { id, docId } = docIdParamSchema.parse({ params: req.params }).params;
    const doc = await getStockMovementDocumentForDownloadSVC(id, docId, audit);
    if (!doc) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    await sendDocumentFile(req, res, doc);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
      next(new HttpError(404, "FILE_NOT_FOUND", "File not found"));
      return;
    }
    next(err);
  }
};
