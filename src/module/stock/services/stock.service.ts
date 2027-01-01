import type {
  StockAnalytics,
  StockArticleCategoryOption,
  StockArticleDetail,
  StockAvailableLotItem,
  StockArticleFamily,
  StockArticleKpis,
  StockBalanceRow,
  StockMatiereEtat,
  StockMatiereNuance,
  StockMatiereSousEtat,
  StockDocument,
  StockEmplacementListItem,
  StockInventorySessionDetail,
  StockInventorySessionLine,
  StockInventorySessionListItem,
  StockLotDetail,
  StockLotGenealogy,
  StockLotListItem,
  StockMagasinDetail,
  StockMagasinKpis,
  StockMagasinListItem,
  StockMovementDetail,
  StockMovementCompensationPreview,
  StockMovementImpactPreview,
  StockMovementListItem,
} from "../types/stock.types";
import type {
  CreateInventorySessionBodyDTO,
  CreateArticleBodyDTO,
  CreateArticleFamilyBodyDTO,
  CreateMatiereEtatBodyDTO,
  CreateMatiereNuanceBodyDTO,
  PreviewMaterialArticleCodeBodyDTO,
  CreateMatiereSousEtatBodyDTO,
  UpdateMatiereNuanceBodyDTO,
  UpdateMatiereEtatBodyDTO,
  UpdateMatiereSousEtatBodyDTO,
  CreateEmplacementBodyDTO,
  CreateLotBodyDTO,
  CreateMagasinBodyDTO,
  CreateMovementBodyDTO,
  CompensateMovementBodyDTO,
  PostMovementBodyDTO,
  ListAnalyticsQueryDTO,
  ListStockAlertsQueryDTO,
  ListInventorySessionsQueryDTO,
  ListArticlesQueryDTO,
  SimilarArticlesQueryDTO,
  ListArticleVersionsQueryDTO,
  ListArticleWhereUsedQueryDTO,
  ListArticleFamiliesQueryDTO,
  ListMatiereEtatsQueryDTO,
  ListMatiereNuancesQueryDTO,
  ListMatiereSousEtatsQueryDTO,
  ListBalancesQueryDTO,
  ListEmplacementsQueryDTO,
  ListLotsQueryDTO,
  ListMagasinsQueryDTO,
  ListMovementsQueryDTO,
  UpsertInventoryLineBodyDTO,
  InventorySessionActionBodyDTO,
  CancelInventorySessionBodyDTO,
  UpdateArticleBodyDTO,
  ValidateArticleBodyDTO,
  ArchiveArticleBodyDTO,
  ReactivateArticleBodyDTO,
  ArticleDocumentMetadataDTO,
  UpdateEmplacementBodyDTO,
  UpdateLotBodyDTO,
  UpdateLotQualityBodyDTO,
  CreateLotGenealogyBodyDTO,
  UpdateMagasinBodyDTO,
  HistoricalImportBodyDTO,
  ListConsolidatedInventoryQueryDTO,
} from "../validators/stock.validators";
import type { AuditContext } from "../repository/stock-movement-core.repository";
import type {
  StockOpeningReferenceInput,
  StockOpeningReferenceResolution,
} from "../repository/stock.repository";
import {
  repoCloseInventorySession,
  repoStartInventorySession,
  repoApproveInventorySession,
  repoCancelInventorySession,
  repoCreateInventorySession,
  repoCreateArticleFamily,
  repoCreateMatiereEtat,
  repoCreateMatiereNuance,
  repoCreateMatiereSousEtat,
  repoUpdateMatiereNuance,
  repoUpdateMatiereEtat,
  repoUpdateMatiereSousEtat,
  repoAttachArticleDocuments,
  repoAttachMovementDocuments,
  repoCancelMovement,
  repoCreateArticle,
  repoCreateLot,
  repoCreateMovement,
  repoPreviewMovement,
  repoCompensateMovement,
  repoPreviewMovementCompensation,
  repoGetInventorySession,
  repoGetStockAnalytics,
  repoListStockAlerts,
  repoGetArticle,
  repoListArticleCategories,
  repoListStockUnits,
  repoListArticleFamilies,
  repoPreviewMaterialArticleCode,
  repoListMatiereEtats,
  repoListMatiereNuances,
  repoListMatiereSousEtats,
  repoGetArticlesKpis,
  repoGetArticleMaterialFacets,
  repoGetLot,
  repoGetMovement,
  repoGetArticleDocumentForDownload,
  repoGetMovementDocumentForDownload,
  repoListArticleDocuments,
  repoListArticles,
  repoListAvailableArticleLots,
  repoListBalances,
  repoListLots,
  repoListInventorySessions,
  repoListInventorySessionLines,
  repoListMovementDocuments,
  repoListMovements,
  repoPostMovement,
  repoRemoveArticleDocument,
  repoRemoveMovementDocument,
  repoUpsertInventoryLine,
  repoUpdateArticle,
  repoValidateArticle,
  repoArchiveArticle,
  repoReactivateArticle,
  repoResolveStockOpeningReferences,
  repoListArticleVersions,
  repoListArticleWhereUsed,
  repoUpdateLot,
  repoUpdateLotQuality,
  repoGetLotGenealogy,
  repoCreateLotGenealogy,
  repoCreateHistoricalImport,
  repoListConsolidatedInventory,
} from "../repository/stock.repository";
import {
  repoActivateMagasin,
  repoCreateEmplacement,
  repoCreateMagasin,
  repoDeactivateMagasin,
  repoGetMagasin,
  repoGetMagasinsKpis,
  repoListEmplacements,
  repoListMagasins,
  repoUpdateEmplacement,
  repoUpdateMagasin,
} from "../repository/stock-locations.repository";
import {
  repoFindSimilarArticles,
  type SimilarArticleMatch,
} from "../repository/stock-article-similarity.repository";

export async function resolveStockOpeningReferencesSVC(
  inputs: StockOpeningReferenceInput[]
): Promise<Map<string, StockOpeningReferenceResolution>> {
  return repoResolveStockOpeningReferences(inputs);
}

export async function listStockInventorySessionsSVC(filters: ListInventorySessionsQueryDTO) {
  return repoListInventorySessions(filters);
}

export async function createStockInventorySessionSVC(
  body: CreateInventorySessionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionListItem> {
  return repoCreateInventorySession(body, audit, idempotencyKey);
}

export async function getStockInventorySessionSVC(id: string): Promise<StockInventorySessionDetail | null> {
  return repoGetInventorySession(id);
}

export async function listStockInventorySessionLinesSVC(id: string): Promise<StockInventorySessionLine[] | null> {
  return repoListInventorySessionLines(id);
}

export async function upsertStockInventorySessionLineSVC(
  sessionId: string,
  body: UpsertInventoryLineBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionLine | null> {
  return repoUpsertInventoryLine(sessionId, body, audit, idempotencyKey);
}

export async function startStockInventorySessionSVC(
  id: string,
  body: InventorySessionActionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionDetail | null> {
  return repoStartInventorySession(id, body, audit, idempotencyKey);
}

export async function approveStockInventorySessionSVC(
  id: string,
  body: InventorySessionActionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionDetail | null> {
  return repoApproveInventorySession(id, body, audit, idempotencyKey);
}

export async function cancelStockInventorySessionSVC(
  id: string,
  body: CancelInventorySessionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionDetail | null> {
  return repoCancelInventorySession(id, body, audit, idempotencyKey);
}

export async function closeStockInventorySessionSVC(
  id: string,
  body: InventorySessionActionBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockInventorySessionDetail | null> {
  return repoCloseInventorySession(id, body, audit, idempotencyKey);
}

export async function listStockArticlesSVC(filters: ListArticlesQueryDTO) {
  return repoListArticles(filters);
}

export async function exportStockArticlesSVC(filters: ListArticlesQueryDTO) {
  const items: Awaited<ReturnType<typeof repoListArticles>>["items"] = [];
  const pageSize = 200;
  const maxRows = 10_000;
  let page = 1;
  let total = 0;

  do {
    const result = await repoListArticles({ ...filters, page, pageSize });
    total = result.total;
    items.push(...result.items);
    page += 1;
  } while (items.length < total && items.length < maxRows);

  return { items: items.slice(0, maxRows), total, truncated: total > maxRows };
}

/** #226 — Consultatif : ne crée rien, ne verrouille rien, ne bloque rien. */
export async function findSimilarStockArticlesSVC(query: SimilarArticlesQueryDTO): Promise<SimilarArticleMatch[]> {
  return repoFindSimilarArticles(query);
}

export async function getStockArticleSVC(id: string, includeCosts = false): Promise<StockArticleDetail | null> {
  return repoGetArticle(id, includeCosts);
}

export async function listAvailableArticleLotsSVC(
  id: string,
  filters: { page: number; limit: number }
): Promise<{ items: StockAvailableLotItem[]; total: number } | null> {
  return repoListAvailableArticleLots(id, filters);
}

export async function getStockArticleMaterialFacetsSVC() {
  return repoGetArticleMaterialFacets();
}

export async function getStockArticlesKpisSVC(): Promise<StockArticleKpis> {
  return repoGetArticlesKpis();
}

export async function listStockArticleCategoriesSVC(): Promise<StockArticleCategoryOption[]> {
  return repoListArticleCategories();
}

export async function listStockUnitsSVC(): Promise<Array<{ code: string; label: string }>> {
  return repoListStockUnits();
}

export async function listStockArticleFamiliesSVC(filters: ListArticleFamiliesQueryDTO): Promise<StockArticleFamily[]> {
  return repoListArticleFamilies(filters);
}

export async function listStockMatiereNuancesSVC(filters: ListMatiereNuancesQueryDTO): Promise<StockMatiereNuance[]> {
  return repoListMatiereNuances(filters);
}

/**
 * #164 — Aperçu de la référence matière.
 *
 * Le même générateur sert l'aperçu et la création : ce que l'écran affiche est
 * ce que la base recevra, ou la création est refusée.
 */
export async function previewMaterialArticleCodeSVC(body: PreviewMaterialArticleCodeBodyDTO) {
  return repoPreviewMaterialArticleCode({
    family_code: body.family_code,
    nuance_id: body.nuance_id ?? null,
    etat_id: body.etat_id ?? null,
    sous_etat_id: body.sous_etat_id ?? null,
    client_proprietaire_id: body.client_proprietaire_id ?? null,
    reference_suffix: body.reference_suffix ?? null,
    dimensions: {
      barre_a_decouper: body.barre_a_decouper ?? false,
      longueur_barre_source_mm: body.longueur_barre_source_mm ?? null,
      longueur_coupe_mm: body.longueur_coupe_mm ?? null,
      longueur_brut_mm: body.longueur_brut_mm ?? null,
      longueur_mm: body.longueur_mm ?? null,
      largeur_mm: body.largeur_mm ?? null,
      hauteur_mm: body.hauteur_mm ?? null,
      epaisseur_mm: body.epaisseur_mm ?? null,
      diametre_mm: body.diametre_mm ?? null,
      largeur_plat_mm: body.largeur_plat_mm ?? null,
    },
  });
}

export async function createStockMatiereNuanceSVC(body: CreateMatiereNuanceBodyDTO, audit: AuditContext): Promise<StockMatiereNuance> {
  return repoCreateMatiereNuance(body, audit);
}

export function updateStockMatiereNuanceSVC(id: number, body: UpdateMatiereNuanceBodyDTO, audit: AuditContext) {
  return repoUpdateMatiereNuance(id, body, audit);
}

export async function listStockMatiereEtatsSVC(filters: ListMatiereEtatsQueryDTO): Promise<StockMatiereEtat[]> {
  return repoListMatiereEtats(filters);
}

export async function createStockMatiereEtatSVC(body: CreateMatiereEtatBodyDTO, audit: AuditContext): Promise<StockMatiereEtat> {
  return repoCreateMatiereEtat(body, audit);
}

export function updateStockMatiereEtatSVC(id: number, body: UpdateMatiereEtatBodyDTO, audit: AuditContext) {
  return repoUpdateMatiereEtat(id, body, audit);
}

export async function listStockMatiereSousEtatsSVC(filters: ListMatiereSousEtatsQueryDTO): Promise<StockMatiereSousEtat[]> {
  return repoListMatiereSousEtats(filters);
}

export async function createStockMatiereSousEtatSVC(body: CreateMatiereSousEtatBodyDTO, audit: AuditContext): Promise<StockMatiereSousEtat> {
  return repoCreateMatiereSousEtat(body, audit);
}

export function updateStockMatiereSousEtatSVC(id: number, body: UpdateMatiereSousEtatBodyDTO, audit: AuditContext) {
  return repoUpdateMatiereSousEtat(id, body, audit);
}

export async function createStockArticleFamilySVC(
  body: CreateArticleFamilyBodyDTO,
  audit: AuditContext
): Promise<StockArticleFamily> {
  return repoCreateArticleFamily(body, audit);
}

export async function createStockArticleSVC(
  body: CreateArticleBodyDTO,
  audit: AuditContext,
  idempotencyKey: string,
  includeCosts = false
): Promise<StockArticleDetail> {
  return repoCreateArticle(body, audit, idempotencyKey, includeCosts);
}

export async function updateStockArticleSVC(
  id: string,
  patch: UpdateArticleBodyDTO,
  audit: AuditContext,
  includeCosts = false
): Promise<StockArticleDetail | null> {
  return repoUpdateArticle(id, patch, audit, includeCosts);
}

export async function validateStockArticleSVC(
  id: string,
  body: ValidateArticleBodyDTO,
  audit: AuditContext,
  includeCosts = false
): Promise<StockArticleDetail | null> {
  return repoValidateArticle(id, body, audit, includeCosts);
}

export async function archiveStockArticleSVC(
  id: string,
  body: ArchiveArticleBodyDTO,
  audit: AuditContext,
  includeCosts = false
): Promise<StockArticleDetail | null> {
  return repoArchiveArticle(id, body, audit, includeCosts);
}

export async function reactivateStockArticleSVC(
  id: string,
  body: ReactivateArticleBodyDTO,
  audit: AuditContext,
  includeCosts = false
): Promise<StockArticleDetail | null> {
  return repoReactivateArticle(id, body, audit, includeCosts);
}

export async function listStockArticleVersionsSVC(id: string, filters: ListArticleVersionsQueryDTO) {
  return repoListArticleVersions(id, filters);
}

export async function listStockArticleWhereUsedSVC(id: string, filters: ListArticleWhereUsedQueryDTO) {
  return repoListArticleWhereUsed(id, filters);
}

export async function listStockMagasinsSVC(filters: ListMagasinsQueryDTO) {
  return repoListMagasins(filters);
}

export async function getStockMagasinSVC(id: string): Promise<StockMagasinDetail | null> {
  return repoGetMagasin(id);
}

export async function getStockMagasinsKpisSVC(): Promise<StockMagasinKpis> {
  return repoGetMagasinsKpis();
}

export async function createStockMagasinSVC(body: CreateMagasinBodyDTO, audit: AuditContext) {
  return repoCreateMagasin(body, audit);
}

export async function updateStockMagasinSVC(
  id: string,
  patch: UpdateMagasinBodyDTO,
  audit: AuditContext
): Promise<StockMagasinDetail["magasin"] | null> {
  return repoUpdateMagasin(id, patch, audit);
}

export async function deactivateStockMagasinSVC(id: string, audit: AuditContext): Promise<StockMagasinDetail["magasin"] | null> {
  return repoDeactivateMagasin(id, audit);
}

export async function activateStockMagasinSVC(id: string, audit: AuditContext): Promise<StockMagasinDetail["magasin"] | null> {
  return repoActivateMagasin(id, audit);
}

export async function listStockEmplacementsSVC(filters: ListEmplacementsQueryDTO) {
  return repoListEmplacements(filters);
}

export async function createStockEmplacementSVC(
  magasinId: string,
  body: CreateEmplacementBodyDTO,
  audit: AuditContext
): Promise<StockEmplacementListItem | null> {
  return repoCreateEmplacement(magasinId, body, audit);
}

export async function updateStockEmplacementSVC(
  id: number,
  patch: UpdateEmplacementBodyDTO,
  audit: AuditContext
): Promise<StockEmplacementListItem | null> {
  return repoUpdateEmplacement(id, patch, audit);
}

export async function listStockLotsSVC(filters: ListLotsQueryDTO) {
  return repoListLots(filters);
}

export async function getStockLotSVC(id: string): Promise<StockLotDetail | null> {
  return repoGetLot(id);
}

export async function createStockLotSVC(body: CreateLotBodyDTO, audit: AuditContext): Promise<StockLotDetail> {
  return repoCreateLot(body, audit);
}

export async function updateStockLotSVC(id: string, patch: UpdateLotBodyDTO, audit: AuditContext): Promise<StockLotDetail | null> {
  return repoUpdateLot(id, patch, audit);
}

export async function updateStockLotQualitySVC(
  id: string,
  body: UpdateLotQualityBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockLotDetail | null> {
  return repoUpdateLotQuality(id, body, audit, idempotencyKey);
}

export async function getStockLotGenealogySVC(id: string): Promise<StockLotGenealogy | null> {
  return repoGetLotGenealogy(id);
}

export async function createStockLotGenealogySVC(
  body: CreateLotGenealogyBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
) {
  return repoCreateLotGenealogy(body, audit, idempotencyKey);
}

export async function listStockBalancesSVC(filters: ListBalancesQueryDTO) {
  return repoListBalances(filters);
}

export async function listConsolidatedInventorySVC(filters: ListConsolidatedInventoryQueryDTO) {
  return repoListConsolidatedInventory(filters);
}

export async function createHistoricalImportSVC(body: HistoricalImportBodyDTO, audit: AuditContext, idempotencyKey: string) {
  return repoCreateHistoricalImport(body, audit, idempotencyKey);
}

export async function listStockAlertsSVC(filters: ListStockAlertsQueryDTO) {
  return repoListStockAlerts(filters);
}

export async function getStockAnalyticsSVC(filters: ListAnalyticsQueryDTO): Promise<StockAnalytics> {
  return repoGetStockAnalytics(filters);
}

export async function listStockMovementsSVC(filters: ListMovementsQueryDTO) {
  return repoListMovements(filters);
}

export async function getStockMovementSVC(id: string): Promise<StockMovementDetail | null> {
  return repoGetMovement(id, undefined, true);
}

export async function createStockMovementSVC(body: CreateMovementBodyDTO, audit: AuditContext): Promise<StockMovementDetail> {
  return repoCreateMovement(body, audit);
}

export async function previewStockMovementSVC(
  body: CreateMovementBodyDTO
): Promise<StockMovementImpactPreview> {
  return repoPreviewMovement(body);
}

export async function previewStockMovementCompensationSVC(
  id: string,
  body: CompensateMovementBodyDTO
): Promise<StockMovementCompensationPreview | null> {
  return repoPreviewMovementCompensation(id, body);
}

export async function compensateStockMovementSVC(
  id: string,
  body: CompensateMovementBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockMovementDetail | null> {
  return repoCompensateMovement(id, body, audit, idempotencyKey);
}

export async function postStockMovementSVC(
  id: string,
  body: PostMovementBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockMovementDetail | null> {
  return repoPostMovement(id, body, audit, idempotencyKey);
}

export async function cancelStockMovementSVC(
  id: string,
  audit: AuditContext,
  idempotencyKey: string
): Promise<StockMovementDetail | null> {
  return repoCancelMovement(id, audit, idempotencyKey);
}

export async function listStockArticleDocumentsSVC(articleId: string): Promise<StockDocument[] | null> {
  return repoListArticleDocuments(articleId);
}

export async function attachStockArticleDocumentsSVC(
  articleId: string,
  documents: Express.Multer.File[],
  metadata: ArticleDocumentMetadataDTO,
  audit: AuditContext
): Promise<StockDocument[] | null> {
  return repoAttachArticleDocuments(articleId, documents, metadata, audit);
}

export async function removeStockArticleDocumentSVC(
  articleId: string,
  documentId: string,
  audit: AuditContext
): Promise<boolean | null> {
  return repoRemoveArticleDocument(articleId, documentId, audit);
}

export async function getStockArticleDocumentForDownloadSVC(
  articleId: string,
  documentId: string,
  audit: AuditContext
) {
  return repoGetArticleDocumentForDownload(articleId, documentId, audit);
}

export async function listStockMovementDocumentsSVC(movementId: string): Promise<StockDocument[] | null> {
  return repoListMovementDocuments(movementId);
}

export async function attachStockMovementDocumentsSVC(
  movementId: string,
  documents: Express.Multer.File[],
  audit: AuditContext
): Promise<StockDocument[] | null> {
  return repoAttachMovementDocuments(movementId, documents, audit);
}

export async function removeStockMovementDocumentSVC(
  movementId: string,
  documentId: string,
  audit: AuditContext
): Promise<boolean | null> {
  return repoRemoveMovementDocument(movementId, documentId, audit);
}

export async function getStockMovementDocumentForDownloadSVC(
  movementId: string,
  documentId: string,
  audit: AuditContext
) {
  return repoGetMovementDocumentForDownload(movementId, documentId, audit);
}
