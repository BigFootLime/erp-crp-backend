import crypto from "node:crypto";
import { assertToolAvailability, openReservations } from "./tool-movement.repository";
import db from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { enqueueEntityChanged } from "../../../shared/realtime/realtime-outbox.service";
import { HttpError } from "../../../utils/httpError";
import { normalizeStoredImagePath } from "../../../utils/imageStorage";
import { findAssetIdsByStorageKeys, findDocumentAssetIdsByStorageKeys } from "../../operational-media/repository/operational-media.repository";
import type {
  OutilDetail,
  OutilListItem,
  OutilPricingResponse,
  OutilPriceHistoryEntry,
  OutilStockMovement,
  OutilSupplierPriceSummary,
  OutilValeurArete,
  OutillageControlCenterSummary,
  OutillageImportBatchSummary,
  OutillageImportBatchSummaryItem,
  OutillageRecentMovement,
  OutillageWorkshopPage,
} from "../types/outil.types";
import type { CreateOutilInput, OutillageWorkshopPageQuery, UpdateOutilInput } from "../validators/outil.validator";
import type { CatalogueSourceProvenance } from "../services/outil-catalogue.service";

type OutilFilters = {
  id_famille?: number;
  id_geometrie?: number;
  q?: string;
  only_in_stock?: boolean;
  limit?: number;
  offset?: number;
};

const workshopSortColumns = {
  outil: "lower(public.unaccent(tool_label))",
  diametre: "diameter",
  famille: "lower(public.unaccent(COALESCE(nom_famille, '')))",
  geometrie: "lower(public.unaccent(COALESCE(nom_geometrie, '')))",
  fabricant: "lower(public.unaccent(COALESCE(nom_fabricant, '')))",
  stock: "array_position(ARRAY['to-count','available','low','under-minimum','rupture'], stock_status)",
} as const;

type WorkshopPageRow = Omit<OutillageWorkshopPage, "items" | "pageSize"> & { items: Record<string, unknown>[] };

type LogMouvementPayload = {
  id_outil: number;
  quantite: number;
  type: string; // 'sortie' | 'entrée' | 'inventaire' | ...
  utilisateur: string;

  // champs enrichis (si colonnes ajoutées via migration BDD)
  user_id?: number | null;
  reason?: string | null;
  source?: string | null; // 'scan' | 'manual' | ...
  note?: string | null;
  affaire_id?: number | null;
  id_fournisseur?: number | null;
  prix_unitaire?: number | null;
};

type DbClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  release?: () => void;
};

function asNullableNumber(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asNullableString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function asInteger(value: unknown, fallback = 0) {
  const parsed = asNullableNumber(value);
  return parsed === null ? fallback : Math.trunc(parsed);
}

function asBoolean(value: unknown) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function asNumberArray(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((item) => typeof item === "number" && Number.isFinite(item))) return [];
  return value;
}

function mediaId(ids: Map<string, string>, value: unknown) {
  const key = normalizeStoredImagePath(asNullableString(value));
  const assetId = key && !/^https?:\/\//i.test(key) ? ids.get(key) ?? null : null;
  return assetId ? { asset_id: assetId, status: "AVAILABLE" as const } : null;
}

async function resolveMediaId(value: unknown) {
  const ids = await findAssetIdsByStorageKeys([asNullableString(value)]);
  return mediaId(ids, value);
}

function mediaKeys(rows: readonly Record<string, unknown>[]) {
  return rows.flatMap((row) => [row.image, row.image_path, row.famille_image_path, row.fabricant_logo, row.plan, row.esquisse].map(asNullableString));
}

function mapOutilListItem(row: Record<string, unknown>, ids: Map<string, string>, documentIds: Map<string, string> = ids): OutilListItem {
  return {
    id_outil: asInteger(row.id_outil),
    id_fabricant: asNullableNumber(row.id_fabricant),
    id_famille: asNullableNumber(row.id_famille),
    id_geometrie: asNullableNumber(row.id_geometrie),
    reference_fabricant: asNullableString(row.reference_fabricant),
    designation_outil_cnc: asNullableString(row.designation_outil_cnc),
    codification: asNullableString(row.codification),
    nom_fabricant: asNullableString(row.nom_fabricant),
    nom_famille: asNullableString(row.nom_famille),
    nom_geometrie: asNullableString(row.nom_geometrie),
    image: mediaId(ids, row.image), image_path: mediaId(ids, row.image_path),
    famille_image_path: mediaId(ids, row.famille_image_path), fabricant_logo: mediaId(ids, row.fabricant_logo),
    // PDFs are valid drawings, never primary images. A separate document map
    // makes that distinction enforceable even where a legacy file key is reused.
    plan: mediaId(documentIds, row.plan), esquisse: mediaId(documentIds, row.esquisse),
    profondeur_utile: asNullableString(row.profondeur_utile),
    matiere_usiner: asNullableString(row.matiere_usiner),
    utilisation: asNullableString(row.utilisation),
    longueur_coupe: asNullableNumber(row.longueur_coupe),
    longueur_detalonnee: asNullableNumber(row.longueur_detalonnee),
    longueur_totale: asNullableNumber(row.longueur_totale),
    diametre_nominal: asNullableNumber(row.diametre_nominal),
    diametre_queue: asNullableNumber(row.diametre_queue),
    diametre_trou: asNullableNumber(row.diametre_trou),
    diametre_detalonnee: asNullableNumber(row.diametre_detalonnee),
    angle_helice: asNullableNumber(row.angle_helice),
    angle_pointe: asNullableNumber(row.angle_pointe),
    angle_filetage: asNullableNumber(row.angle_filetage),
    norme_filetage: asNullableString(row.norme_filetage),
    pas_filetage: asNullableNumber(row.pas_filetage),
    type_arrosage: asNullableString(row.type_arrosage),
    type_entree: asNullableString(row.type_entree),
    nombre_dents: asNullableNumber(row.nombre_dents),
    quantite_stock: asInteger(row.quantite_stock),
    quantite_reservee: asInteger(row.quantite_reservee),
    quantite_disponible: row.quantite_stock == null || asBoolean(row.stock_absent) || asBoolean(row.inventory_required) ? null :
      Math.max(0,asInteger(row.quantite_stock)-asInteger(row.quantite_reservee)),
    quantite_minimale: asInteger(row.quantite_minimale),
    inventory_required: asBoolean(row.inventory_required),
  };
}

async function resolveOutilMediaMaps(rows: readonly Record<string, unknown>[]) {
  const [images, documents] = await Promise.all([
    findAssetIdsByStorageKeys(mediaKeys(rows)),
    findDocumentAssetIdsByStorageKeys(rows.flatMap((row) => [asNullableString(row.plan), asNullableString(row.esquisse)])),
  ]);
  return { images, documents };
}

function mapStockMovement(row: Record<string, unknown>): OutilStockMovement {
  return {
    id_mouvement: asInteger(row.id_mouvement),
    type_mouvement: asNullableString(row.type_mouvement),
    quantite: asInteger(row.quantite),
    date_mouvement: asNullableString(row.date_mouvement),
    utilisateur: asNullableString(row.utilisateur),
    user_id: asNullableNumber(row.user_id),
    reason: asNullableString(row.reason),
    source: asNullableString(row.source),
    note: asNullableString(row.note),
    commentaire: asNullableString(row.commentaire),
    affaire_id: asNullableNumber(row.affaire_id),
    id_fournisseur: asNullableNumber(row.id_fournisseur),
    fournisseur_nom: asNullableString(row.fournisseur_nom),
    prix_unitaire: asNullableNumber(row.prix_unitaire),
  };
}

function mapPriceHistoryEntry(row: Record<string, unknown>): OutilPriceHistoryEntry {
  return {
    id_historique: asInteger(row.id_historique),
    id_outil: asNullableNumber(row.id_outil),
    id_fournisseur: asNullableNumber(row.id_fournisseur),
    fournisseur_nom: asNullableString(row.fournisseur_nom),
    date_prix: asNullableString(row.date_prix),
    prix: asNullableNumber(row.prix) ?? 0,
  };
}

function mapSupplierSummary(row: Record<string, unknown>): OutilSupplierPriceSummary {
  return {
    id_fournisseur: asInteger(row.id_fournisseur),
    fournisseur_nom: asNullableString(row.fournisseur_nom) ?? "Fournisseur inconnu",
    transactions_count: asInteger(row.transactions_count),
    min_price: asNullableNumber(row.min_price),
    max_price: asNullableNumber(row.max_price),
    avg_price: asNullableNumber(row.avg_price),
    last_price: asNullableNumber(row.last_price),
    last_price_date: asNullableString(row.last_price_date),
  };
}

function mapRecentMovement(row: Record<string, unknown>): OutillageRecentMovement {
  return {
    ...mapStockMovement(row),
    id_outil: asInteger(row.id_outil),
    reference_fabricant: asNullableString(row.reference_fabricant),
    designation_outil_cnc: asNullableString(row.designation_outil_cnc),
    codification: asNullableString(row.codification),
    nom_famille: asNullableString(row.nom_famille),
    nom_geometrie: asNullableString(row.nom_geometrie),
    nom_fabricant: asNullableString(row.nom_fabricant),
  };
}

function mapImportBatchSummary(row: Record<string, unknown>): OutillageImportBatchSummaryItem {
  return {
    id_import_batch: asInteger(row.id_import_batch),
    source_filename: asNullableString(row.source_filename),
    source_catalogue: asNullableString(row.source_catalogue),
    status: asNullableString(row.status),
    created_tools_count: asInteger(row.created_tools_count),
    rejected_rows_count: asInteger(row.rejected_rows_count),
    warning_rows_count: asInteger(row.warning_rows_count),
    created_at: asNullableString(row.created_at),
    finished_at: asNullableString(row.finished_at),
  };
}

function isUndefinedColumnError(error: unknown): error is { code: string } {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "42703";
}

async function hasTable(tableName: string) {
  const result = await db.query(`SELECT to_regclass($1) AS table_name`, [tableName]);
  return Boolean(result.rows[0]?.table_name);
}

async function hasTableWith(client: DbClient, tableName: string) {
  const result = await client.query(`SELECT to_regclass($1) AS table_name`, [tableName]);
  return Boolean(result.rows[0]?.table_name);
}

async function requireMasterSupplierTable(client: DbClient, fournisseurIds: readonly string[]) {
  if (fournisseurIds.length === 0) return;
  if (!(await hasTableWith(client, "public.outillage_tool_fournisseur_master"))) {
    throw new HttpError(503, "OUTILLAGE_MASTER_SUPPLIER_SCHEMA_UNAVAILABLE", "Les liens fournisseur maître Outillage ne sont pas disponibles sur cette base.");
  }
}

async function getOutilBaseRow(client: DbClient, id: number) {
  const result = await client.query(
    `
      SELECT
        o.*,
        f.name AS nom_fabricant,
        f.logo AS fabricant_logo,
        fam.nom_famille,
        fam.image_path AS famille_image_path,
        g.nom_geometrie,
        g.image_path,
        COALESCE(s.quantite, 0) AS quantite_stock,
        (s.id_outil IS NULL) AS stock_absent,
        COALESCE(pending.reserved,0) AS quantite_reservee,
        COALESCE(s.quantite_minimale, 0)::int AS quantite_minimale,
        (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required,
        cp.source_selection_id AS catalogue_selection_id,
        cp.source_document AS catalogue_source_document,
        cp.source_sha256 AS catalogue_source_sha256,
        cp.source_page AS catalogue_source_page,
        cp.source_rect AS catalogue_source_rect,
        cp.confirmed_at::text AS catalogue_confirmed_at,
        to_jsonb(cp) -> 'source_specifications' AS catalogue_source_specifications
      FROM gestion_outils_outil o
      LEFT JOIN gestion_outils_fabricant f ON o.id_fabricant = f.id_fabricant
      LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
      LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
      LEFT JOIN gestion_outils_stock s ON o.id_outil = s.id_outil
      LEFT JOIN (${openReservations}) pending ON pending.id_outil = o.id_outil
      LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
      WHERE o.id_outil = $1
      LIMIT 1
    `,
    [id]
  );

  return result.rows[0] ?? null;
}

function uniquePositiveIntegers(values: Array<number | null | undefined>) {
  return Array.from(
    new Set(
      values
        .map((value) => asInteger(value, 0))
        .filter((value) => Number.isInteger(value) && value > 0)
    )
  );
}

export const outilRepository = {
  async exists(id: number) {
    const result = await db.query(`SELECT 1 AS ok FROM gestion_outils_outil WHERE id_outil = $1 LIMIT 1`, [id]);
    return Boolean(result.rows[0]);
  },

  async assertCatalogueProvenanceSchema(): Promise<void> {
    const result = await db.query(`
      SELECT
        to_regclass('public.gestion_outils_catalogue_provenance') AS table_name,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'gestion_outils_stock' AND column_name = 'last_inventory_at'
        ) AS inventory_column
    `);
    if (!result.rows[0]?.table_name || !asBoolean(result.rows[0]?.inventory_column)) {
      throw new HttpError(503, "OUTILLAGE_CATALOGUE_PROVENANCE_UNAVAILABLE", "La provenance catalogue n'est pas encore disponible.");
    }
  },

  async createCatalogueProvenance(
    client: DbClient,
    id_outil: number,
    source: CatalogueSourceProvenance,
    actor: { id: number | null | undefined; username: string },
    sourceSpecifications?: Record<string, unknown>
  ): Promise<void> {
    if (!actor.id) throw new HttpError(401, "UNAUTHORIZED", "Authentification requise");
    const hasSpecifications = sourceSpecifications && Object.keys(sourceSpecifications).length > 0;
    await client.query(
      hasSpecifications
        ? `INSERT INTO gestion_outils_catalogue_provenance (
            id_outil, source_selection_id, source_document, source_sha256, source_page, source_rect,
            confirmed_by_user_id, confirmed_by_username, confirmed_at, source_specifications
          ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, NOW(), $9::jsonb)`
        : `INSERT INTO gestion_outils_catalogue_provenance (
            id_outil, source_selection_id, source_document, source_sha256, source_page, source_rect,
            confirmed_by_user_id, confirmed_by_username, confirmed_at
          ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, NOW())`,
      hasSpecifications
        ? [id_outil, source.selectionId, source.document, source.sha256, source.page, JSON.stringify(source.rect), actor.id, actor.username, JSON.stringify(sourceSpecifications)]
        : [id_outil, source.selectionId, source.document, source.sha256, source.page, JSON.stringify(source.rect), actor.id, actor.username]
    );
  },

  async getControlCenterSummary(): Promise<OutillageControlCenterSummary> {
    const [stockSummary, movementSummary, hasImportBatches] = await Promise.all([
      db.query(
        `
          SELECT
            COUNT(*)::int AS total_tools,
            COUNT(*) FILTER (WHERE COALESCE(s.quantite, 0) = 0 AND NOT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL))::int AS stock_ruptures,
            COUNT(*) FILTER (
              WHERE COALESCE(s.quantite, 0) <= COALESCE(s.quantite_minimale, 0)
                AND COALESCE(s.quantite_minimale, 0) > 0
                AND NOT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL)
            )::int AS under_minimum,
            COUNT(*) FILTER (
              WHERE COALESCE(s.quantite, 0) <= COALESCE(s.quantite_minimale, 0)
                AND COALESCE(s.quantite_minimale, 0) > 0
                AND NOT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL)
            )::int AS to_replenish,
            COUNT(*) FILTER (WHERE cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL)::int AS inventory_pending,
            COUNT(DISTINCT o.id_famille)::int AS families_count,
            COUNT(DISTINCT o.id_geometrie)::int AS geometries_count,
            COUNT(DISTINCT o.id_fabricant)::int AS manufacturers_count
          FROM gestion_outils_outil o
          LEFT JOIN gestion_outils_stock s ON s.id_outil = o.id_outil
          LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
        `
      ),
      db.query(
        `
          SELECT COUNT(*)::int AS movements_today
          FROM gestion_outils_mouvement_stock
          WHERE date_mouvement::date = CURRENT_DATE
        `
      ),
      hasTable("public.gestion_outils_import_batch"),
    ]);

    const row = stockSummary.rows[0] ?? {};
    return {
      total_tools: asInteger(row.total_tools),
      stock_ruptures: asInteger(row.stock_ruptures),
      under_minimum: asInteger(row.under_minimum),
      to_replenish: asInteger(row.to_replenish),
      families_count: asInteger(row.families_count),
      geometries_count: asInteger(row.geometries_count),
      manufacturers_count: asInteger(row.manufacturers_count),
      movements_today: asInteger(movementSummary.rows[0]?.movements_today),
      active_sorties: null,
      active_sorties_available: false,
      import_batches_available: hasImportBatches,
      inventory_pending: asInteger(row.inventory_pending),
    };
  },

  async getRecentMovements(limit: number): Promise<OutillageRecentMovement[]> {
    const result = await db.query(
      `
        SELECT
          m.id_mouvement,
          m.id_outil,
          m.type_mouvement,
          m.quantite,
          m.date_mouvement::text AS date_mouvement,
          m.commentaire,
          m.utilisateur,
          m.user_id,
          m.reason,
          m.source,
          m.note,
          m.affaire_id,
          m.id_fournisseur,
          fs.nom AS fournisseur_nom,
          m.prix_unitaire,
          o.reference_fabricant,
          o.designation_outil_cnc,
          o.codification,
          fam.nom_famille,
          g.nom_geometrie,
          fab.name AS nom_fabricant
        FROM gestion_outils_mouvement_stock m
        JOIN gestion_outils_outil o ON o.id_outil = m.id_outil
        LEFT JOIN gestion_outils_fournisseur fs ON fs.id_fournisseur = m.id_fournisseur
        LEFT JOIN gestion_outils_famille fam ON fam.id_famille = o.id_famille
        LEFT JOIN gestion_outils_geometrie g ON g.id_geometrie = o.id_geometrie
        LEFT JOIN gestion_outils_fabricant fab ON fab.id_fabricant = o.id_fabricant
        ORDER BY m.date_mouvement DESC NULLS LAST, m.id_mouvement DESC
        LIMIT $1
      `,
      [limit]
    );

    return result.rows.map(mapRecentMovement);
  },

  async getImportBatchesSummary(limit: number): Promise<OutillageImportBatchSummary> {
    const configured = await hasTable("public.gestion_outils_import_batch");
    if (!configured) return { configured: false, batches: [] };

    const result = await db.query(
      `
        SELECT
          id_import_batch,
          source_filename,
          source_catalogue,
          status,
          created_tools_count,
          rejected_rows_count,
          warning_rows_count,
          created_at::text AS created_at,
          finished_at::text AS finished_at
        FROM gestion_outils_import_batch
        ORDER BY created_at DESC NULLS LAST, id_import_batch DESC
        LIMIT $1
      `,
      [limit]
    );

    return {
      configured: true,
      batches: result.rows.map(mapImportBatchSummary),
    };
  },

  // 🔍 Trouver un outil par son ID
  async findById(id: number) {
    const baseRow = await getOutilBaseRow(db, id);
    if (!baseRow) return null;

    // This projection is optional until the test-only schema is promoted.
    // Legacy databases must still be able to read an outil detail.
    const {rows:[features]} = await db.query<{master:boolean; offers:boolean; receipts:boolean; linked:boolean}>(`
      SELECT to_regclass('public.outillage_tool_fournisseur_master') IS NOT NULL AS master,
        to_regclass('public.outillage_tool_supplier_catalogue') IS NOT NULL AS offers,
        to_regclass('public.outillage_tool_actual_purchase_prices') IS NOT NULL
          AND to_regclass('public.outillage_tool_receipt_idempotence') IS NOT NULL AS receipts,
        EXISTS(SELECT 1 FROM public.article_tool_links WHERE tool_id=$1) AS linked`, [id]);
    const masterSupplierTableAvailable = features?.master === true;
    const offers = masterSupplierTableAvailable && features?.offers === true;

    const [fournisseurs, fournisseursMaster, revetements, valeursAretes, recentMovements] = await Promise.all([
      db.query(
        `
          SELECT f.id_fournisseur AS id, f.nom AS label
          FROM gestion_outils_outil_fournisseur oof
          JOIN gestion_outils_fournisseur f ON f.id_fournisseur = oof.id_fournisseur
          WHERE oof.id_outil = $1
          ORDER BY f.nom
        `,
        [id]
      ),
      masterSupplierTableAvailable
        ? db.query(`SELECT f.id::text AS id, f.nom AS label FROM outillage_tool_fournisseur_master link
          JOIN fournisseurs f ON f.id=link.fournisseur_id WHERE link.id_outil=$1 ORDER BY f.nom`, [id])
        : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      db.query(
        `
          SELECT r.id_revetement AS id, r.nom AS label
          FROM gestion_outils_outil_revetement oor
          JOIN gestion_outils_revetement r ON r.id_revetement = oor.id_revetement
          WHERE oor.id_outil = $1
          ORDER BY r.nom
        `,
        [id]
      ),
      db.query(
        `
          SELECT
            vac.id_valeur_arete,
            vac.id_arete_coupe,
            ac.nom_arete_coupe,
            vac.valeur
          FROM gestion_outils_valeur_arete_coupe vac
          LEFT JOIN gestion_outils_arete_coupe ac ON ac.id_arete_coupe = vac.id_arete_coupe
          WHERE vac.id_outil = $1
          ORDER BY ac.nom_arete_coupe NULLS LAST, vac.id_valeur_arete
        `,
        [id]
      ),
      db.query(
        `
          SELECT
            m.id_mouvement,
            m.type_mouvement,
            m.quantite,
            m.date_mouvement::text AS date_mouvement,
            m.commentaire,
            m.utilisateur,
            m.user_id,
            m.reason,
            m.source,
            m.note,
            m.affaire_id,
            m.id_fournisseur,
            f.nom AS fournisseur_nom,
            m.prix_unitaire
          FROM gestion_outils_mouvement_stock m
          LEFT JOIN gestion_outils_fournisseur f ON f.id_fournisseur = m.id_fournisseur
          WHERE m.id_outil = $1
          ORDER BY m.date_mouvement DESC NULLS LAST, m.id_mouvement DESC
          LIMIT 50
        `,
        [id]
      ),
    ]);

    const media = await resolveOutilMediaMaps([baseRow]);
    return {
      ...mapOutilListItem(baseRow, media.images, media.documents),
      purchasing: { offers, receipts: offers && features?.receipts === true, articleLinked: features?.linked === true },
      fournisseurs: fournisseurs.rows.map((row) => ({ id: asInteger(row.id), label: asNullableString(row.label) ?? "" })),
      fournisseur_ids: fournisseursMaster.rows.map((row) => ({ id: String(row.id), label: asNullableString(row.label) ?? "" })),
      revetements: revetements.rows.map((row) => ({ id: asInteger(row.id), label: asNullableString(row.label) ?? "" })),
      valeurs_aretes: valeursAretes.rows.map(
        (row) =>
          ({
            id_valeur_arete: asInteger(row.id_valeur_arete),
            id_arete_coupe: asNullableNumber(row.id_arete_coupe),
            nom_arete_coupe: asNullableString(row.nom_arete_coupe),
            valeur: asNullableNumber(row.valeur),
          }) satisfies OutilValeurArete
      ),
      recent_movements: recentMovements.rows.map(mapStockMovement),
      catalogue_source: baseRow.catalogue_selection_id
        ? {
          selection_id: String(baseRow.catalogue_selection_id),
          document: String(baseRow.catalogue_source_document ?? ""),
          sha256: String(baseRow.catalogue_source_sha256 ?? ""),
          page: asInteger(baseRow.catalogue_source_page),
          rect: asNumberArray(baseRow.catalogue_source_rect),
          confirmed_at: asNullableString(baseRow.catalogue_confirmed_at),
          source_specifications: baseRow.catalogue_source_specifications && typeof baseRow.catalogue_source_specifications === "object"
            ? baseRow.catalogue_source_specifications as Record<string, unknown>
            : null,
        }
        : null,
    } satisfies OutilDetail;
  },

  // 🔍 Trouver un outil par sa référence fabricant (code barre)
  async findByReferenceFabricant(reference_fabricant: string, client?: any) {
    const dbClient = client || (await db.connect());
    let releaseClient = false;

    try {
      if (!client) releaseClient = true;

      const query = `
        SELECT 
          o.*,

          ARRAY(
            SELECT id_fournisseur
            FROM gestion_outils_outil_fournisseur
            WHERE id_outil = o.id_outil
          ) AS fournisseurs,

          ARRAY(
            SELECT id_revetement
            FROM gestion_outils_outil_revetement
            WHERE id_outil = o.id_outil
          ) AS revetements,

          ARRAY(
            SELECT json_build_object(
              'id_arete_coupe', v.id_arete_coupe,
              'valeur', v.valeur
            )
            FROM gestion_outils_valeur_arete_coupe v
            WHERE v.id_outil = o.id_outil
          ) AS valeurs_aretes

        FROM gestion_outils_outil o
        WHERE lower(btrim(o.reference_fabricant)) = lower(btrim($1))
        LIMIT 2
      `;

      const result = await dbClient.query(query, [reference_fabricant]);
      if (result.rows.length > 1) throw new HttpError(409,"TOOL_REFERENCE_AMBIGUOUS",
        "Cette référence correspond à plusieurs outils. Sélectionnez la fiche du bon fabricant dans le catalogue.")
      return result.rows[0] || null;
    } finally {
      if (releaseClient) dbClient.release();
    }
  },

  // 📋 Liste filtrée/paginée pour l’UI (cards)
  async findAllFiltered(filters: OutilFilters) {
    const {
      id_famille,
      id_geometrie,
      q,
      only_in_stock,
      limit = 50,
      offset = 0,
    } = filters;

    const where: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (id_famille) {
      where.push(`o.id_famille = $${idx++}`);
      params.push(id_famille);
    }

    if (id_geometrie) {
      where.push(`o.id_geometrie = $${idx++}`);
      params.push(id_geometrie);
    }

    if (q && q.trim()) {
      where.push(
        `(o.reference_fabricant ILIKE $${idx} OR o.designation_outil_cnc ILIKE $${idx} OR o.codification ILIKE $${idx})`
      );
      params.push(`%${q.trim()}%`);
      idx++;
    }

    if (only_in_stock) {
      // A quantity received or returned before the first physical count is not
      // available for tablet withdrawal. The inventory transaction is the only
      // operation that clears this state.
      where.push(`TRUNC(COALESCE(s.quantite,0)) > COALESCE(pending.reserved,0) AND NOT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL)`);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const result = await db.query(
      `
      SELECT
        o.*,
        f.name AS nom_fabricant,
        f.logo AS fabricant_logo,
        fam.nom_famille,
        fam.image_path AS famille_image_path,
        g.nom_geometrie,
        g.image_path,
        COALESCE(s.quantite, 0) AS quantite_stock,
        (s.id_outil IS NULL) AS stock_absent,
        COALESCE(pending.reserved,0) AS quantite_reservee,
        COALESCE(s.quantite_minimale, 0) AS quantite_minimale,
        (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required
      FROM gestion_outils_outil o
      LEFT JOIN gestion_outils_fabricant f ON o.id_fabricant = f.id_fabricant
      LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
      LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
      LEFT JOIN gestion_outils_stock s ON o.id_outil = s.id_outil
      LEFT JOIN (${openReservations}) pending ON pending.id_outil = o.id_outil
      LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
      ${whereSql}
      ORDER BY o.id_outil DESC
      LIMIT $${idx++} OFFSET $${idx++}
      `,
      [...params, limit, offset]
    );

    const media = await resolveOutilMediaMaps(result.rows);
    return result.rows.map((row) => mapOutilListItem(row, media.images, media.documents));
  },

  async getWorkshopPage(query: OutillageWorkshopPageQuery): Promise<OutillageWorkshopPage> {
    const sortDirection = query.sortDir === "asc" ? "ASC" : "DESC";
    const sortByDiameter = query.sortBy === "diametre";
    const nulls = sortByDiameter ? " NULLS LAST" : "";
    const orderBy = `${workshopSortColumns[query.sortBy]} ${sortDirection}${nulls}, id_outil DESC`;
    const matchAllTerms = query.qMode === "terms";
    const searchTerms = !query.q ? [] : matchAllTerms ? query.q.split(/\s+/) : [query.q];
    const requestedDiameter = Number(query.diameter);
    const diameterValue = query.diameter && Number.isFinite(requestedDiameter) ? requestedDiameter : null;

    const result = await db.query<WorkshopPageRow>(
      `
      WITH search_terms AS (
        SELECT lower(public.unaccent(term)) AS term FROM unnest($5::text[]) AS input(term)
      ),
      catalogue_values AS (
        SELECT o.id_outil, o.id_famille, o.id_geometrie, o.id_fabricant,
          fam.nom_famille, g.nom_geometrie, f.name AS nom_fabricant,
          COALESCE(s.quantite, 0) AS quantite_stock,
        (s.id_outil IS NULL) AS stock_absent,
        COALESCE(pending.reserved,0) AS quantite_reservee,
          COALESCE(s.quantite_minimale, 0) AS quantite_minimale,
          (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required,
          technical.diameter,
          concat_ws(' ',
            COALESCE(NULLIF(o.designation_outil_cnc, ''), NULLIF(o.reference_fabricant, ''), NULLIF(o.codification, ''), 'OUTIL SANS DESIGNATION'),
            COALESCE(NULLIF(o.reference_fabricant, ''), NULLIF(o.codification, ''), 'OUTIL-' || o.id_outil::text),
            COALESCE(o.codification, '')
          ) AS tool_label,
          CASE WHEN cardinality($5::text[]) > 0 THEN lower(public.unaccent(
            array_to_string(ARRAY[o.designation_outil_cnc, o.reference_fabricant, o.codification,
              fam.nom_famille, g.nom_geometrie, f.name,
              CASE WHEN NOT $12::boolean THEN trim_scale(technical.diameter)::text END,
              extra.fields->>'matiere_usiner', extra.fields->>'utilisation',
              CASE WHEN NOT $12::boolean THEN extra.fields->>'type_arrosage' END,
              CASE WHEN NOT $12::boolean THEN extra.fields->>'type_entree' END], ' ', '')
          )) END AS search_text
        FROM gestion_outils_outil o
        LEFT JOIN gestion_outils_fabricant f ON o.id_fabricant = f.id_fabricant
        LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
        LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
        LEFT JOIN gestion_outils_stock s ON o.id_outil = s.id_outil
      LEFT JOIN (${openReservations}) pending ON pending.id_outil = o.id_outil
        LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
        -- Older catalogues may omit optional technical fields used by search.
        LEFT JOIN LATERAL (
          SELECT to_jsonb(o) AS fields
          WHERE cardinality($5::text[]) > 0 OR $10::text <> '' OR $13::boolean
          OFFSET 0
        ) extra ON true
        LEFT JOIN LATERAL (
          SELECT CASE WHEN char_length(extra.fields->>'diametre_nominal') <= 64
            AND extra.fields->>'diametre_nominal' ~ '^[+-]?[0-9]+([.][0-9]+)?$'
            THEN (extra.fields->>'diametre_nominal')::numeric END AS diameter
        ) technical ON true
      ),
      catalogue AS MATERIALIZED (
        SELECT catalogue_values.*, CASE
          WHEN inventory_required THEN 'to-count'
          WHEN TRUNC(quantite_stock) <= 0 THEN 'rupture'
          WHEN TRUNC(quantite_minimale) > 0 AND TRUNC(quantite_stock) <= TRUNC(quantite_minimale) THEN 'under-minimum'
          WHEN TRUNC(quantite_minimale) > 0 AND TRUNC(quantite_stock) <= TRUNC(quantite_minimale) + 1 THEN 'low'
          ELSE 'available'
        END AS stock_status
        FROM catalogue_values
      ),
      filtered AS MATERIALIZED (
        SELECT * FROM catalogue
        WHERE (cardinality($1::int[]) = 0 OR id_famille = ANY($1::int[]))
          AND (cardinality($2::int[]) = 0 OR id_geometrie = ANY($2::int[]))
          AND (cardinality($3::int[]) = 0 OR id_fabricant = ANY($3::int[]))
          AND (cardinality($4::text[]) = 0 OR stock_status = ANY($4::text[]))
          AND NOT EXISTS (SELECT 1 FROM search_terms WHERE strpos(search_text, term) = 0)
          AND (NOT $9::boolean OR (TRUNC(quantite_stock) > quantite_reservee AND NOT inventory_required))
          AND ($10::text = '' OR ($11::numeric IS NOT NULL AND (
            ABS(diameter - $11::numeric) < 0.0001
            OR starts_with(trim_scale(ROUND(diameter, 3))::text, $10::text)
          )))
          AND CASE $6::text
            WHEN 'all' THEN true
            WHEN 'critical' THEN stock_status IN ('under-minimum', 'rupture')
            WHEN 'to-replenish' THEN stock_status IN ('under-minimum', 'rupture')
            WHEN 'under-minimum' THEN stock_status = 'under-minimum'
            WHEN 'rupture' THEN stock_status = 'rupture'
            ELSE false
          END
      ),
      pagination AS (
        SELECT COUNT(*)::int AS total,
          LEAST($7::int, GREATEST(1, CEIL(COUNT(*)::numeric / $8::int)::int)) AS page
        FROM filtered
      ),
      selected AS (
        SELECT id_outil, ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS position
        FROM filtered
        ORDER BY ${orderBy}
        LIMIT $8::int OFFSET ((SELECT page FROM pagination) - 1) * $8::int
      ),
      items AS (
        SELECT o.*, c.nom_famille, c.nom_geometrie, c.nom_fabricant,
          f.logo AS fabricant_logo, fam.image_path AS famille_image_path, g.image_path,
          c.quantite_stock, c.stock_absent, c.quantite_reservee, c.quantite_minimale, c.inventory_required, selected.position
        FROM selected
        JOIN catalogue c USING (id_outil)
        JOIN gestion_outils_outil o USING (id_outil)
        LEFT JOIN gestion_outils_fabricant f ON o.id_fabricant = f.id_fabricant
        LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
        LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
      ),
      facet_counts AS (
        SELECT 'families' AS kind, id_famille AS id,
          COALESCE(NULLIF(nom_famille, ''), 'FAMILLE ' || id_famille::text) AS label, COUNT(*)::int AS count
        FROM catalogue WHERE id_famille IS NOT NULL
        GROUP BY id_famille, nom_famille
        UNION ALL
        SELECT 'geometries', id_geometrie,
          COALESCE(NULLIF(nom_geometrie, ''), 'GEOMETRIE ' || id_geometrie::text), COUNT(*)::int
        FROM catalogue WHERE id_geometrie IS NOT NULL
          AND (cardinality($1::int[]) = 0 OR id_famille = ANY($1::int[]))
        GROUP BY id_geometrie, nom_geometrie
        UNION ALL
        SELECT 'manufacturers', id_fabricant,
          COALESCE(NULLIF(nom_fabricant, ''), 'FABRICANT ' || id_fabricant::text), COUNT(*)::int
        FROM catalogue WHERE id_fabricant IS NOT NULL
        GROUP BY id_fabricant, nom_fabricant
      ),
      facets AS (
        SELECT kind, jsonb_agg(to_jsonb(facet_counts) - 'kind' ORDER BY lower(public.unaccent(label)), id) AS options
        FROM facet_counts GROUP BY kind
      )
      SELECT pagination.total, pagination.page,
        (SELECT COUNT(*)::int FROM catalogue
          WHERE quantite_stock <= quantite_minimale AND NOT inventory_required) AS "criticalCount",
        COALESCE((SELECT jsonb_agg(to_jsonb(items) - 'position' ORDER BY position) FROM items), '[]'::jsonb) AS items,
        jsonb_build_object(
          'families', COALESCE((SELECT options FROM facets WHERE kind = 'families'), '[]'::jsonb),
          'geometries', COALESCE((SELECT options FROM facets WHERE kind = 'geometries'), '[]'::jsonb),
          'manufacturers', COALESCE((SELECT options FROM facets WHERE kind = 'manufacturers'), '[]'::jsonb)
        ) AS facets
      FROM pagination
      `,
      [query.familyIds, query.geometryIds, query.manufacturerIds, query.stockStatuses,
        searchTerms, query.segment, query.page, query.pageSize, query.onlyInStock, query.diameter, diameterValue,
        matchAllTerms, sortByDiameter]
    );
    const { items, ...page } = result.rows[0];
    const media = await resolveOutilMediaMaps(items);
    return { ...page, pageSize: query.pageSize, items: items.map((row) => mapOutilListItem(row, media.images, media.documents)) };
  },

  // 🚨 Outils sous le stock minimum
  async getLowStock() {
    const result = await db.query(`
      SELECT
        o.id_outil,
        o.reference_fabricant,
        o.designation_outil_cnc,
        fam.nom_famille,
        g.nom_geometrie,
        COALESCE(s.quantite, 0) AS quantite_stock,
        COALESCE(s.quantite_minimale, 0) AS quantite_minimale
      FROM gestion_outils_outil o
      LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
      LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
      LEFT JOIN gestion_outils_stock s ON o.id_outil = s.id_outil
      LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
      WHERE COALESCE(s.quantite, 0) <= COALESCE(s.quantite_minimale, 0)
        AND NOT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL)
      ORDER BY COALESCE(s.quantite, 0) ASC, o.id_outil DESC
    `);

    const ids = await findAssetIdsByStorageKeys(result.rows.map((row) => asNullableString(row.image_path)));
    return result.rows.map((row) => ({
      ...row,
      quantite_stock: asInteger(row.quantite_stock),
      quantite_minimale: asInteger(row.quantite_minimale),
    }));
  },

  // ➕ Créer un nouvel outil + gérer les relations + init stock
  async assertCreationRelations(
    client: DbClient,
    data: CreateOutilInput | UpdateOutilInput,
    supplierIds: number[]
  ) {
    if (data.id_geometrie) {
      const geometry = await client.query(
        `SELECT 1 FROM gestion_outils_geometrie WHERE id_geometrie = $1 AND id_famille = $2 LIMIT 1`,
        [data.id_geometrie, data.id_famille]
      );
      if (!geometry.rows[0]) {
        throw new HttpError(422, "GEOMETRY_FAMILY_MISMATCH", "La geometrie ne correspond pas a la famille selectionnee");
      }
    }

    if (data.revetements?.length) {
      const result = await client.query(
        `
        SELECT id_revetement
        FROM gestion_outils_revetement
        WHERE id_fabricant = $1 AND id_revetement = ANY($2::int[])
        `,
        [data.id_fabricant, data.revetements]
      );
      if (result.rows.length !== data.revetements.length) {
        throw new HttpError(422, "REVETEMENT_FABRICANT_MISMATCH", "Un revetement ne correspond pas au fabricant selectionne");
      }
    }

    if (data.id_geometrie && data.valeurs_aretes?.length) {
      const mapping = await client.query(
        `SELECT id_arete_coupe FROM gestion_outils_geometrie_aretecoupe WHERE id_geometrie = $1`,
        [data.id_geometrie]
      );
      if (mapping.rows.length) {
        const allowed = new Set(mapping.rows.map((row) => asInteger(row.id_arete_coupe)));
        const invalid = data.valeurs_aretes.some((item) => !allowed.has(asInteger(item.id_arete_coupe)));
        if (invalid) {
          throw new HttpError(422, "ARETE_GEOMETRIE_MISMATCH", "Une arete de coupe ne correspond pas a la geometrie selectionnee");
        }
      }
    }

    if (supplierIds.length) {
      const configured = await client.query(
        `SELECT COUNT(*)::int AS count FROM gestion_outils_fournisseur_fabricant WHERE id_fabricant = $1`,
        [data.id_fabricant]
      );
      if (asInteger(configured.rows[0]?.count) > 0) {
        const linked = await client.query(
          `
          SELECT id_fournisseur
          FROM gestion_outils_fournisseur_fabricant
          WHERE id_fabricant = $1 AND id_fournisseur = ANY($2::int[])
          `,
          [data.id_fabricant, supplierIds]
        );
        if (linked.rows.length !== supplierIds.length) {
          throw new HttpError(422, "FOURNISSEUR_FABRICANT_MISMATCH", "Un fournisseur ne correspond pas au fabricant selectionne");
        }
      }
    }
  },

  async assertReferenceFabricantAvailable(
    client: DbClient,
    id_fabricant: number,
    reference_fabricant?: string | null,
    excludeId?: number
  ) {
    const reference = reference_fabricant?.trim();
    if (!reference) return;

    const result = await client.query(
      `
        SELECT id_outil
        FROM gestion_outils_outil
        WHERE id_fabricant = $1
          AND LOWER(reference_fabricant) = LOWER($2)
          AND ($3::int IS NULL OR id_outil <> $3::int)
        LIMIT 1
      `,
      [id_fabricant, reference, excludeId ?? null]
    );

    if (result.rows[0]) {
      throw new HttpError(
        409,
        "REFERENCE_FABRICANT_DUPLICATE",
        "Cette reference fabricant existe deja pour ce fabricant"
      );
    }
  },

  async create(
    data: CreateOutilInput & {
      esquisse?: string | null;
      plan?: string | null;
      image?: string | null;
      utilisateur: string;
      user_id?: number | null;
    },
    client: DbClient
  ): Promise<number> {
    const supplierIds = uniquePositiveIntegers([
      ...(data.fournisseurs ?? []),
      ...(data.prix_fournisseurs ?? []).map((item) => item.id_fournisseur),
      data.stock_initial_id_fournisseur,
    ]);

    await requireMasterSupplierTable(client, data.fournisseur_ids ?? []);
    await this.assertCreationRelations(client, data, supplierIds);
    await this.assertReferenceFabricantAvailable(client, data.id_fabricant, data.reference_fabricant);

    const result = await client.query(
      `
      INSERT INTO gestion_outils_outil (
        id_fabricant, id_famille, id_geometrie,
        reference_fabricant, designation_outil_cnc, codification, matiere_usiner,
        profondeur_utile, utilisation,
        longueur_coupe, longueur_detalonnee, longueur_totale,
        diametre_nominal, diametre_queue, diametre_trou, diametre_detalonnee,
        angle_helice, angle_pointe, angle_filetage,
        norme_filetage, pas_filetage, type_arrosage, type_entree, nombre_dents,
        esquisse, plan, image
      )
      VALUES (
        $1, $2, $3,
        $4, $5, $6, $7,
        $8, $9,
        $10, $11, $12,
        $13, $14, $15, $16,
        $17, $18, $19,
        $20, $21, $22, $23, $24,
        $25, $26, $27
      )
      RETURNING id_outil
      `,
      [
        data.id_fabricant,
        data.id_famille,
        data.id_geometrie,
        data.reference_fabricant,
        data.designation_outil_cnc,
        data.codification,
        data.matiere_usiner,
        data.profondeur_utile,
        data.utilisation,
        data.longueur_coupe,
        data.longueur_detalonnee,
        data.longueur_totale,
        data.diametre_nominal,
        data.diametre_queue,
        data.diametre_trou,
        data.diametre_detalonnee,
        data.angle_helice,
        data.angle_pointe,
        data.angle_filetage,
        data.norme_filetage,
        data.pas_filetage,
        data.type_arrosage,
        data.type_entree,
        data.nombre_dents,
        normalizeStoredImagePath(data.esquisse),
        normalizeStoredImagePath(data.plan),
        normalizeStoredImagePath(data.image),
      ]
    );

    const id_outil = asInteger(result.rows[0]?.id_outil);
    const initialQuantity = asInteger(data.quantite_stock ?? 0);

    // ✅ Stock initial (UPSERT)
    await this.initStock(client, id_outil, initialQuantity, data.quantite_minimale ?? 0);

    // 🔗 relations
    if (supplierIds.length) await this.linkFournisseurs(client, id_outil, supplierIds);
    if (data.fournisseur_ids !== undefined) await this.replaceMasterFournisseurs(client, id_outil, data.fournisseur_ids);
    if (data.revetements?.length) await this.linkRevetements(client, id_outil, data.revetements);
    if (data.valeurs_aretes?.length) await this.linkValeursAretes(client, id_outil, data.valeurs_aretes);
    if (data.prix_fournisseurs?.length) {
      await this.insertUniqueHistoriquePrixRows(client, id_outil, data.prix_fournisseurs);
    }

    if (initialQuantity > 0) {
      await this.logMouvementStock(client, {
        id_outil,
        quantite: initialQuantity,
        type: "entrée",
        utilisateur: data.utilisateur,
        user_id: data.user_id ?? null,
        reason: data.stock_initial_reason ?? "creation_outil",
        source: "creation",
        note: data.stock_initial_note ?? null,
        affaire_id: null,
        id_fournisseur: data.stock_initial_id_fournisseur ?? null,
        prix_unitaire: data.stock_initial_prix_unitaire ?? null,
      });

      if (data.stock_initial_id_fournisseur && data.stock_initial_prix_unitaire !== undefined) {
        await this.insertUniqueHistoriquePrixRows(client, id_outil, [
          {
            id_fournisseur: data.stock_initial_id_fournisseur,
            prix: data.stock_initial_prix_unitaire,
          },
        ]);
      }
    }

    return id_outil;
  },

  async update(
    id_outil: number,
    data: UpdateOutilInput & { esquisse?: string | null; plan?: string | null; image?: string | null },
    client: DbClient
  ) {
    const existing = await getOutilBaseRow(client, id_outil);
    if (!existing) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable");
    const supplierIds = uniquePositiveIntegers([
      ...(data.fournisseurs ?? []),
      ...(data.prix_fournisseurs ?? []).map((item) => item.id_fournisseur),
    ]);

    await requireMasterSupplierTable(client, data.fournisseur_ids ?? []);
    await this.assertCreationRelations(client, data, supplierIds);
    await this.assertReferenceFabricantAvailable(client, data.id_fabricant, data.reference_fabricant, id_outil);

    await client.query(
      `
        UPDATE gestion_outils_outil
        SET
          id_fabricant = $2,
          id_famille = $3,
          id_geometrie = $4,
          reference_fabricant = $5,
          designation_outil_cnc = $6,
          codification = $7,
          matiere_usiner = $8,
          profondeur_utile = $9,
          utilisation = $10,
          longueur_coupe = $11,
          longueur_detalonnee = $12,
          longueur_totale = $13,
          diametre_nominal = $14,
          diametre_queue = $15,
          diametre_trou = $16,
          diametre_detalonnee = $17,
          angle_helice = $18,
          angle_pointe = $19,
          angle_filetage = $20,
          norme_filetage = $21,
          pas_filetage = $22,
          type_arrosage = $23,
          type_entree = $24,
          nombre_dents = $25,
          esquisse = $26,
          plan = $27,
          image = $28
        WHERE id_outil = $1
      `,
      [
        id_outil,
        data.id_fabricant,
        data.id_famille,
        data.id_geometrie ?? null,
        data.reference_fabricant ?? null,
        data.designation_outil_cnc,
        data.codification,
        data.matiere_usiner ?? null,
        data.profondeur_utile ?? null,
        data.utilisation ?? null,
        data.longueur_coupe ?? null,
        data.longueur_detalonnee ?? null,
        data.longueur_totale ?? null,
        data.diametre_nominal ?? null,
        data.diametre_queue ?? null,
        data.diametre_trou ?? null,
        data.diametre_detalonnee ?? null,
        data.angle_helice ?? null,
        data.angle_pointe ?? null,
        data.angle_filetage ?? null,
        data.norme_filetage ?? null,
        data.pas_filetage ?? null,
        data.type_arrosage ?? null,
        data.type_entree ?? null,
        data.nombre_dents ?? null,
        normalizeStoredImagePath(data.esquisse ?? asNullableString(existing.esquisse)),
        normalizeStoredImagePath(data.plan ?? asNullableString(existing.plan)),
        normalizeStoredImagePath(data.image ?? asNullableString(existing.image)),
      ]
    );

    await this.updateStockSettings(client, id_outil, data.quantite_minimale ?? 0);
    await this.replaceFournisseurs(client, id_outil, supplierIds);
    if (data.fournisseur_ids !== undefined) await this.replaceMasterFournisseurs(client, id_outil, data.fournisseur_ids);
    await this.replaceRevetements(client, id_outil, data.revetements ?? []);
    await this.replaceValeursAretes(client, id_outil, data.valeurs_aretes ?? []);
    if (data.prix_fournisseurs?.length) {
      await this.insertUniqueHistoriquePrixRows(client, id_outil, data.prix_fournisseurs);
    }
  },

  async setOutilUploadPaths(
    client: DbClient,
    id_outil: number,
    paths: { esquisse?: string; plan?: string; image?: string }
  ) {
    if (!paths.esquisse && !paths.plan && !paths.image) return;
    const result = await client.query(
      `
        UPDATE gestion_outils_outil
        SET
          esquisse = COALESCE($2, esquisse),
          plan = COALESCE($3, plan),
          image = COALESCE($4, image)
        WHERE id_outil = $1
        RETURNING id_outil
      `,
      [
        id_outil,
        normalizeStoredImagePath(paths.esquisse),
        normalizeStoredImagePath(paths.plan),
        normalizeStoredImagePath(paths.image),
      ]
    );
    if (!result.rows[0]) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable");
  },

  async delete(id_outil: number, client: DbClient) {
    const existing = await getOutilBaseRow(client, id_outil);
    if (!existing) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable");

    await client.query(`DELETE FROM gestion_outils_historique_prix WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_mouvement_stock WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_stock WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_outil_fournisseur WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_outil_revetement WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_valeur_arete_coupe WHERE id_outil = $1`, [id_outil]);
    await client.query(`DELETE FROM gestion_outils_outil WHERE id_outil = $1`, [id_outil]);

    return {
      image: asNullableString(existing.image),
      plan: asNullableString(existing.plan),
      esquisse: asNullableString(existing.esquisse),
    };
  },

  // ➕ Initialiser stock (UPSERT recommandé)
  async initStock(client: DbClient, id_outil: number, quantite: number, quantite_minimale: number = 0) {
    const qte = Number(quantite ?? 0);
    const qteMin = Number(quantite_minimale ?? 0);

    // On crée une ligne stock même si 0 pour simplifier l'UI + éviter "stock introuvable"
    await client.query(
      `
      INSERT INTO gestion_outils_stock (id_outil, quantite, quantite_minimale, date_maj)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (id_outil) DO UPDATE SET
        quantite = EXCLUDED.quantite,
        quantite_minimale = EXCLUDED.quantite_minimale,
        date_maj = NOW()
      `,
      [id_outil, qte, qteMin]
    );
  },

  async updateStockSettings(client: DbClient, id_outil: number, quantite_minimale: number = 0) {
    const qteMin = Number(quantite_minimale ?? 0);

    await client.query(
      `
      INSERT INTO gestion_outils_stock (id_outil, quantite, quantite_minimale, date_maj)
      VALUES ($1, 0, $2, NOW())
      ON CONFLICT (id_outil) DO UPDATE SET
        quantite_minimale = EXCLUDED.quantite_minimale,
        date_maj = NOW()
      `,
      [id_outil, qteMin]
    );
  },

  // ➕ Ajouter au stock
  async addToStock(client: DbClient, id_outil: number, quantite: number) {
    const qte = Number(quantite);
    if (!Number.isFinite(qte) || qte <= 0) throw new HttpError(422, "INVALID_QTY", "Quantite invalide pour l'entree stock");

    const pending = await client.query(`SELECT (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required
      FROM gestion_outils_stock s LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil=s.id_outil
      WHERE s.id_outil=$1 FOR UPDATE OF s`, [id_outil]);
    if (asBoolean(pending.rows[0]?.inventory_required)) throw new HttpError(409, "INVENTORY_REQUIRED", "Un inventaire physique doit être confirmé avant toute réception de stock");
    if (!pending.rows[0]) {
      const provenance = await client.query(`SELECT 1 FROM gestion_outils_catalogue_provenance WHERE id_outil=$1`, [id_outil]);
      if (provenance.rows[0]) throw new HttpError(409, "INVENTORY_REQUIRED", "Un inventaire physique doit être confirmé avant toute réception de stock");
    }
    const r = await client.query(
      `
      UPDATE gestion_outils_stock
         SET quantite = quantite + $1,
             date_maj = NOW()
       WHERE id_outil = $2
      `,
      [qte, id_outil]
    );

    if (r.rowCount === 0) {
      await client.query(
        `
        INSERT INTO gestion_outils_stock (id_outil, quantite, quantite_minimale, date_maj)
        VALUES ($1, $2, 0, NOW())
        `,
        [id_outil, qte]
      );
    }
  },

  // ➖ Déduire du stock (LOCK)
  async removeFromStock(client: DbClient, id_outil: number, quantity: number) {
    const qte = Number(quantity);
    if (!Number.isFinite(qte) || qte <= 0) throw new HttpError(422, "INVALID_QTY", "Quantite invalide pour la sortie stock");

    const res = await client.query(
      `
        SELECT
          s.quantite,
          (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required
        FROM gestion_outils_stock s
        LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = s.id_outil
        WHERE s.id_outil = $1
        FOR UPDATE OF s
      `,
      [id_outil]
    );

    if (res.rowCount === 0) throw new HttpError(404, "STOCK_NOT_FOUND", "Stock introuvable pour cet outil");
    if (asBoolean(res.rows[0].inventory_required)) {
      throw new HttpError(409, "INVENTORY_REQUIRED", "Un inventaire physique doit être confirmé avant toute sortie de stock");
    }

    const currentStock = Number(res.rows[0].quantite);
    if (currentStock < qte) throw new HttpError(409, "INSUFFICIENT_STOCK", `Stock insuffisant pour l'outil ${id_outil}`);
    await assertToolAvailability(client, id_outil, currentStock, qte);

    await client.query(
      `UPDATE gestion_outils_stock SET quantite = quantite - $1, date_maj = NOW() WHERE id_outil = $2`,
      [qte, id_outil]
    );
  },

  // 🧾 Ajuster stock en valeur absolue (inventaire)
  async setStockAbsolute(client: DbClient, id_outil: number, newQty: number) {
    const qty = Number(newQty);
    if (!Number.isFinite(qty) || qty < 0) throw new HttpError(422, "INVALID_QTY", "Quantite d'inventaire invalide");

    // lock
    await client.query(
      `SELECT quantite FROM gestion_outils_stock WHERE id_outil = $1 FOR UPDATE`,
      [id_outil]
    );

    const r = await client.query(
      `UPDATE gestion_outils_stock SET quantite = $1, date_maj = NOW(), last_inventory_at = NOW() WHERE id_outil = $2`,
      [qty, id_outil]
    );

    if (r.rowCount === 0) {
      await client.query(
        `INSERT INTO gestion_outils_stock (id_outil, quantite, quantite_minimale, date_maj, last_inventory_at)
         VALUES ($1, $2, 0, NOW(), NOW())`,
        [id_outil, qty]
      );
    }
  },

  // 💶 Historique prix
  async insertHistoriquePrix(client: DbClient, id_outil: number, prix: number, id_fournisseur: number) {
    const p = Number(prix);
    if (!Number.isFinite(p) || p < 0) throw new HttpError(422, "INVALID_PRICE", "Prix invalide");

    await client.query(
      `
      INSERT INTO gestion_outils_historique_prix (id_outil, prix, date_prix, id_fournisseur)
      VALUES ($1, $2, NOW(), $3)
      `,
      [id_outil, p, id_fournisseur]
    );
  },

  // 🧾 Journaliser un mouvement (compatible ancien schéma + nouveau schéma)
  async insertUniqueHistoriquePrixRows(
    client: DbClient,
    id_outil: number,
    rows: { id_fournisseur: number; prix: number }[]
  ) {
    const seen = new Set<string>();
    for (const row of rows) {
      const id_fournisseur = asInteger(row.id_fournisseur);
      const prix = Number(row.prix);
      const key = `${id_fournisseur}:${prix}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.insertHistoriquePrix(client, id_outil, prix, id_fournisseur);
    }
  },

  async logMouvementStock(client: any, payload: LogMouvementPayload) {
    // On tente d'insérer avec les colonnes enrichies.
    // Si ta BDD n'a pas encore les colonnes, on fallback sur l'ancien INSERT.
    try {
      const result = await client.query(
        `
        INSERT INTO gestion_outils_mouvement_stock
          (
            id_outil,
            quantite,
            type_mouvement,
            utilisateur,
            user_id,
            reason,
            source,
            note,
            affaire_id,
            id_fournisseur,
            prix_unitaire,
            commentaire,
            date_mouvement
          )
        VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
        RETURNING id_mouvement::text AS id_mouvement, date_mouvement::text AS date_mouvement
        `,
        [
          payload.id_outil,
          payload.quantite,
          payload.type,
          payload.utilisateur,
          payload.user_id ?? null,
          payload.reason ?? null,
          payload.source ?? null,
          payload.note ?? null,
          payload.affaire_id ?? null,
          payload.id_fournisseur ?? null,
          payload.prix_unitaire ?? null,
          payload.note ?? payload.reason ?? null,
        ]
      );
      const row = result.rows[0];
      if (!row?.id_mouvement) throw new Error("OUTILLAGE_MOVEMENT_INSERT_FAILED");
      return { id: String(row.id_mouvement), date: String(row.date_mouvement) };
    } catch (err: unknown) {
      if (!isUndefinedColumnError(err)) throw err;

      // fallback ancien schéma
      const result = await client.query(
        `
        INSERT INTO gestion_outils_mouvement_stock (id_outil, quantite, type_mouvement, utilisateur, date_mouvement)
        VALUES ($1, $2, $3, $4, NOW())
        RETURNING id_mouvement::text AS id_mouvement, date_mouvement::text AS date_mouvement
        `,
        [payload.id_outil, payload.quantite, payload.type, payload.utilisateur]
      );
      const row = result.rows[0];
      if (!row?.id_mouvement) throw new Error("OUTILLAGE_MOVEMENT_INSERT_FAILED");
      return { id: String(row.id_mouvement), date: String(row.date_mouvement) };
    }
  },

  async replaceFournisseurs(client: DbClient, id_outil: number, fournisseurs: number[]) {
    await client.query(`DELETE FROM gestion_outils_outil_fournisseur WHERE id_outil = $1`, [id_outil]);
    await this.linkFournisseurs(client, id_outil, fournisseurs);
  },

  async replaceMasterFournisseurs(client: DbClient, id_outil: number, fournisseurIds: string[]) {
    await requireMasterSupplierTable(client, fournisseurIds);
    if (fournisseurIds.length === 0 && !(await hasTableWith(client, "public.outillage_tool_fournisseur_master"))) return;
    await client.query(`DELETE FROM outillage_tool_fournisseur_master WHERE id_outil=$1`, [id_outil]);
    for (const fournisseurId of [...new Set(fournisseurIds)]) {
      const inserted = await client.query(`INSERT INTO outillage_tool_fournisseur_master(id_outil,fournisseur_id)
        SELECT $1,f.id FROM fournisseurs f JOIN fournisseur_domaine_lien dl ON dl.fournisseur_id=f.id AND dl.domaine_code='outillage'
        WHERE f.id=$2::uuid AND f.actif=true ON CONFLICT DO NOTHING RETURNING fournisseur_id`, [id_outil, fournisseurId]);
      if (!inserted.rows[0]) throw new HttpError(422, "OUTILLAGE_SUPPLIER_INVALID", "Le fournisseur maître doit être actif et qualifié Outillage");
    }
  },

  async replaceRevetements(client: DbClient, id_outil: number, revetements: number[]) {
    await client.query(`DELETE FROM gestion_outils_outil_revetement WHERE id_outil = $1`, [id_outil]);
    await this.linkRevetements(client, id_outil, revetements);
  },

  async replaceValeursAretes(
    client: DbClient,
    id_outil: number,
    valeurs: { id_arete_coupe: number; valeur: number }[]
  ) {
    await client.query(`DELETE FROM gestion_outils_valeur_arete_coupe WHERE id_outil = $1`, [id_outil]);
    await this.linkValeursAretes(client, id_outil, valeurs);
  },

  // 🔗 Lier fournisseurs
  async linkFournisseurs(client: any, id_outil: number, fournisseurs: number[]) {
    const queries = fournisseurs.map((fid) =>
      client.query(
        `
        INSERT INTO gestion_outils_outil_fournisseur (id_outil, id_fournisseur)
        VALUES ($1, $2)
        ON CONFLICT DO NOTHING
        `,
        [id_outil, fid]
      )
    );
    await Promise.all(queries);
  },

  // 🔗 Lier revêtements
  async linkRevetements(client: any, id_outil: number, revetements: number[]) {
    const queries = revetements.map((rid) =>
      client.query(
        `INSERT INTO gestion_outils_outil_revetement (id_outil, id_revetement) VALUES ($1, $2)`,
        [id_outil, rid]
      )
    );
    await Promise.all(queries);
  },

  // 🔗 Lier valeurs arêtes
  async linkValeursAretes(
    client: any,
    id_outil: number,
    valeurs: { id_arete_coupe: number; valeur: number }[]
  ) {
    const queries = valeurs.map(({ id_arete_coupe, valeur }) =>
      client.query(
        `INSERT INTO gestion_outils_valeur_arete_coupe (id_outil, id_arete_coupe, valeur) VALUES ($1, $2, $3)`,
        [id_outil, id_arete_coupe, valeur]
      )
    );
    await Promise.all(queries);
  },

  // 📦 Familles
  async getFamilles() {
    const result = await db.query(
      `SELECT id_famille, nom_famille, image_path FROM gestion_outils_famille ORDER BY ordre NULLS LAST, nom_famille`
    );
    const ids = await findAssetIdsByStorageKeys(result.rows.map((row) => asNullableString(row.image_path)));
    return result.rows.map((row) => ({
      value: asInteger(row.id_famille),
      label: asNullableString(row.nom_famille) ?? "",
      imagePath: mediaId(ids, row.image_path),
    }));
  },

  async createFamille(nom_famille: string, image_path: string | null, client: DbClient = db) {
    const result = await client.query(
      `
        INSERT INTO gestion_outils_famille (nom_famille, image_path)
        VALUES ($1, $2)
        RETURNING id_famille, nom_famille, image_path
      `,
      [nom_famille, normalizeStoredImagePath(image_path)]
    );

    const row = result.rows[0];
    return {
      value: asInteger(row.id_famille),
      label: asNullableString(row.nom_famille) ?? "",
      imagePath: await resolveMediaId(row.image_path),
    };
  },

  async updateFamille(
    id_famille: number,
    nom_famille: string,
    image_path?: string | null,
    client: DbClient = db
  ) {
    const result = await client.query(
      `
        UPDATE gestion_outils_famille
        SET
          nom_famille = $2,
          image_path = COALESCE($3, image_path)
        WHERE id_famille = $1
        RETURNING id_famille, nom_famille, image_path
      `,
      [id_famille, nom_famille, normalizeStoredImagePath(image_path)]
    );

    if (!result.rows[0]) throw new HttpError(404, "FAMILLE_NOT_FOUND", "Famille introuvable");

    const row = result.rows[0];
    return {
      value: asInteger(row.id_famille),
      label: asNullableString(row.nom_famille) ?? "",
      imagePath: await resolveMediaId(row.image_path),
    };
  },

  async setFamilleImagePath(client: DbClient, id_famille: number, image_path: string) {
    const result = await client.query(
      `UPDATE gestion_outils_famille SET image_path = $2 WHERE id_famille = $1 RETURNING id_famille`,
      [id_famille, normalizeStoredImagePath(image_path)]
    );
    if (!result.rows[0]) throw new HttpError(404, "FAMILLE_NOT_FOUND", "Famille introuvable");
  },

  // 🏭 Fabricants
  async getFabricants() {
    const result = await db.query(`SELECT id_fabricant, name FROM gestion_outils_fabricant ORDER BY name`);
    return result.rows.map((row: any) => ({ value: row.id_fabricant, label: row.name }));
  },

  async createFabricant(
    nom_fabricant: string,
    logo: string | null,
    fournisseur_ids: string[],
    client: DbClient = db
  ) {
    if (fournisseur_ids.length && !(await hasTableWith(client, "public.outillage_fabricant_fournisseur_master"))) {
      throw new HttpError(503, "OUTILLAGE_MASTER_SUPPLIER_SCHEMA_UNAVAILABLE", "Les liens fournisseur maître Outillage ne sont pas disponibles sur cette base.");
    }
    const result = await client.query(
      `INSERT INTO gestion_outils_fabricant (name, logo) VALUES ($1, $2) RETURNING id_fabricant`,
      [nom_fabricant, normalizeStoredImagePath(logo)]
    );

    const id_fabricant = asInteger(result.rows[0]?.id_fabricant);
    for (const fournisseur_id of [...new Set(fournisseur_ids)]) {
      await client.query(
        `INSERT INTO outillage_fabricant_fournisseur_master(id_fabricant,fournisseur_id)
         SELECT $1, f.id FROM fournisseurs f JOIN fournisseur_domaine_lien dl ON dl.fournisseur_id=f.id AND dl.domaine_code='outillage'
         WHERE f.id=$2::uuid AND f.actif=true
         ON CONFLICT DO NOTHING`, [id_fabricant, fournisseur_id]
      );
    }
    return id_fabricant;
  },

  async updateFabricant(
    id_fabricant: number,
    nom_fabricant: string,
    logo: string | null,
    fournisseur_ids: string[],
    client: DbClient = db
  ) {
    if (fournisseur_ids.length && !(await hasTableWith(client, "public.outillage_fabricant_fournisseur_master"))) {
      throw new HttpError(503, "OUTILLAGE_MASTER_SUPPLIER_SCHEMA_UNAVAILABLE", "Les liens fournisseur maître Outillage ne sont pas disponibles sur cette base.");
    }
    const result = await client.query(
      `
        UPDATE gestion_outils_fabricant
        SET
          name = $2,
          logo = COALESCE($3, logo)
        WHERE id_fabricant = $1
        RETURNING id_fabricant, name, logo
      `,
      [id_fabricant, nom_fabricant, normalizeStoredImagePath(logo)]
    );

    if (!result.rows[0]) throw new HttpError(404, "FABRICANT_NOT_FOUND", "Fabricant introuvable");

    if (!(await hasTableWith(client, "public.outillage_fabricant_fournisseur_master"))) {
      return {
        value: asInteger(result.rows[0].id_fabricant),
        label: asNullableString(result.rows[0].name) ?? "",
        logo: await resolveMediaId(result.rows[0].logo),
      };
    }

    await client.query(`DELETE FROM outillage_fabricant_fournisseur_master WHERE id_fabricant = $1`, [id_fabricant]);
    for (const fournisseur_id of [...new Set(fournisseur_ids)]) {
      await client.query(
        `INSERT INTO outillage_fabricant_fournisseur_master(id_fabricant,fournisseur_id)
         SELECT $1, f.id FROM fournisseurs f JOIN fournisseur_domaine_lien dl ON dl.fournisseur_id=f.id AND dl.domaine_code='outillage'
         WHERE f.id=$2::uuid AND f.actif=true ON CONFLICT DO NOTHING`, [id_fabricant, fournisseur_id]
      );
    }

    const row = result.rows[0];
    return {
      value: asInteger(row.id_fabricant),
      label: asNullableString(row.name) ?? "",
      logo: await resolveMediaId(row.logo),
    };
  },

  async setFabricantLogo(client: DbClient, id_fabricant: number, logo: string) {
    const result = await client.query(
      `UPDATE gestion_outils_fabricant SET logo = $2 WHERE id_fabricant = $1 RETURNING id_fabricant`,
      [id_fabricant, normalizeStoredImagePath(logo)]
    );
    if (!result.rows[0]) throw new HttpError(404, "FABRICANT_NOT_FOUND", "Fabricant introuvable");
  },

  // 🤝 Fournisseurs
  async getFournisseurs(fabricantId?: number) {
    if (fabricantId) {
      const result = await db.query(
        `
        SELECT f.id_fournisseur, f.nom
        FROM gestion_outils_fournisseur f
        INNER JOIN gestion_outils_fournisseur_fabricant ff
          ON f.id_fournisseur = ff.id_fournisseur
        WHERE ff.id_fabricant = $1
        ORDER BY f.nom
        `,
        [fabricantId]
      );

      return result.rows.map((row: any) => ({ value: row.id_fournisseur, label: row.nom }));
    }

    const result = await db.query(`SELECT id_fournisseur, nom FROM gestion_outils_fournisseur ORDER BY nom`);
    return result.rows.map((row: any) => ({ value: row.id_fournisseur, label: row.nom }));
  },

  async createFournisseur(data: any) {
    const {
      nom,
      adresse_ligne,
      house_no,
      postcode,
      city,
      country,
      phone_num,
      email,
      nom_commercial,
    } = data;

    const client = await db.connect();
    return withRealtimeOutboxTransaction(client, async () => {
      const result = await client.query(
        `
        INSERT INTO gestion_outils_fournisseur
          (nom, adresse_ligne, house_no, postcode, city, country, phone_num, email, nom_commercial)
        VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id_fournisseur::text AS id_fournisseur
        `,
        [nom, adresse_ligne, house_no, postcode, city, country, phone_num, email, nom_commercial]
      );
      const id = String(result.rows[0]?.id_fournisseur ?? "");
      if (!id) throw new Error("OUTILLAGE_SUPPLIER_INSERT_FAILED");
      await enqueueEntityChanged(client, {
        entityType: "OUTIL_FOURNISSEUR",
        entityId: id,
        action: "created",
        module: "outillage",
        at: new Date().toISOString(),
        invalidateKeys: ["outils-fournisseurs", "outils", "outil-pricing"],
      }, {
        deduplicationKey: `outillage:fournisseur:${id}:created`,
      });
      return id;
    });
  },

  async updateFournisseur(id_fournisseur: number, data: any) {
    const {
      nom,
      adresse_ligne,
      house_no,
      postcode,
      city,
      country,
      phone_num,
      email,
      nom_commercial,
    } = data;

    const realtimeMutationId = crypto.randomUUID();
    const client = await db.connect();
    return withRealtimeOutboxTransaction(client, async () => {
      const result = await client.query(
        `
        UPDATE gestion_outils_fournisseur
        SET
          nom = $2,
          adresse_ligne = $3,
          house_no = $4,
          postcode = $5,
          city = $6,
          country = $7,
          phone_num = $8,
          email = $9,
          nom_commercial = $10
        WHERE id_fournisseur = $1
        RETURNING id_fournisseur, nom
        `,
        [id_fournisseur, nom, adresse_ligne, house_no, postcode, city, country, phone_num, email, nom_commercial]
      );
      if (!result.rows[0]) throw new HttpError(404, "FOURNISSEUR_NOT_FOUND", "Fournisseur introuvable");
      await enqueueEntityChanged(client, {
        entityType: "OUTIL_FOURNISSEUR",
        entityId: String(id_fournisseur),
        action: "updated",
        module: "outillage",
        at: new Date().toISOString(),
        invalidateKeys: ["outils-fournisseurs", "outils", "outil-pricing"],
      }, {
        deduplicationKey: `outillage:fournisseur:${id_fournisseur}:updated:${realtimeMutationId}`,
      });
      return {
        value: asInteger(result.rows[0].id_fournisseur),
        label: asNullableString(result.rows[0].nom) ?? "",
      };
    });
  },

  // 🧠 Géométries (par famille)
  async getGeometries(id_famille?: number) {
    let query = "SELECT * FROM gestion_outils_geometrie";
    const values: any[] = [];

    if (id_famille) {
      query += " WHERE id_famille = $1";
      values.push(id_famille);
    }

    query += " ORDER BY ordre NULLS LAST, nom_geometrie";

    const result = await db.query(query, values);

    const ids = await findAssetIdsByStorageKeys(result.rows.map((row) => asNullableString(row.image_path)));
    return result.rows.map((row) => ({
      value: asInteger(row.id_geometrie),
      label: asNullableString(row.nom_geometrie) ?? "",
      imagePath: mediaId(ids, row.image_path),
    }));
  },

  async createGeometrie(
    nom_geometrie: string,
    id_famille: number,
    image_path: string | null,
    client: DbClient = db
  ) {
    const result = await client.query(
      `
        INSERT INTO gestion_outils_geometrie (nom_geometrie, id_famille, image_path)
        VALUES ($1, $2, $3)
        RETURNING id_geometrie, nom_geometrie, id_famille, image_path
      `,
      [nom_geometrie, id_famille, normalizeStoredImagePath(image_path)]
    );

    const row = result.rows[0];
    return {
      value: asInteger(row.id_geometrie),
      label: asNullableString(row.nom_geometrie) ?? "",
      id_famille: asInteger(row.id_famille),
      imagePath: await resolveMediaId(row.image_path),
    };
  },

  async updateGeometrie(
    id_geometrie: number,
    nom_geometrie: string,
    id_famille: number,
    image_path?: string | null,
    client: DbClient = db
  ) {
    const result = await client.query(
      `
        UPDATE gestion_outils_geometrie
        SET
          nom_geometrie = $2,
          id_famille = $3,
          image_path = COALESCE($4, image_path)
        WHERE id_geometrie = $1
        RETURNING id_geometrie, nom_geometrie, id_famille, image_path
      `,
      [id_geometrie, nom_geometrie, id_famille, normalizeStoredImagePath(image_path)]
    );

    if (!result.rows[0]) throw new HttpError(404, "GEOMETRIE_NOT_FOUND", "Geometrie introuvable");

    const row = result.rows[0];
    return {
      value: asInteger(row.id_geometrie),
      label: asNullableString(row.nom_geometrie) ?? "",
      id_famille: asInteger(row.id_famille),
      imagePath: await resolveMediaId(row.image_path),
    };
  },

  async setGeometrieImagePath(client: DbClient, id_geometrie: number, image_path: string) {
    const result = await client.query(
      `UPDATE gestion_outils_geometrie SET image_path = $2 WHERE id_geometrie = $1 RETURNING id_geometrie`,
      [id_geometrie, normalizeStoredImagePath(image_path)]
    );
    if (!result.rows[0]) throw new HttpError(404, "GEOMETRIE_NOT_FOUND", "Geometrie introuvable");
  },

  // 🎨 Revêtements
  async getRevetements(id_fabricant?: number) {
    let query = "SELECT id_revetement, nom FROM gestion_outils_revetement";
    const params: any[] = [];

    if (id_fabricant) {
      query += " WHERE id_fabricant = $1";
      params.push(id_fabricant);
    }

    query += " ORDER BY nom";

    const result = await db.query(query, params);
    return result.rows.map((row: any) => ({ value: row.id_revetement, label: row.nom }));
  },

  async createRevetement(nom: string, id_fabricant: number) {
    const client = await db.connect();
    return withRealtimeOutboxTransaction(client, async () => {
      const result = await client.query(
        `INSERT INTO gestion_outils_revetement (nom, id_fabricant) VALUES ($1, $2) RETURNING id_revetement`,
        [nom, id_fabricant]
      );
      const id = asInteger(result.rows[0]?.id_revetement);
      if (!id) throw new Error("OUTILLAGE_COATING_INSERT_FAILED");
      await enqueueEntityChanged(client, {
        entityType: "OUTIL_REVETEMENT",
        entityId: String(id),
        action: "created",
        module: "outillage",
        at: new Date().toISOString(),
        invalidateKeys: ["outils-revetements", "outils"],
      }, {
        deduplicationKey: `outillage:revetement:${id}:created`,
      });
      return id;
    });
  },

  // 🪓 Arêtes (par géométrie)
  async getAretes(id_geometrie?: number) {
    if (id_geometrie) {
      const result = await db.query(
        `
        SELECT gac.id_arete_coupe, ac.nom_arete_coupe
        FROM gestion_outils_geometrie_aretecoupe gac
        JOIN gestion_outils_arete_coupe ac ON gac.id_arete_coupe = ac.id_arete_coupe
        WHERE gac.id_geometrie = $1
        ORDER BY ac.nom_arete_coupe
        `,
        [id_geometrie]
      );

      return result.rows.map((row: any) => ({
        value: row.id_arete_coupe.toString(),
        label: row.nom_arete_coupe,
      }));
    }

    const result = await db.query(
      `SELECT id_arete_coupe, nom_arete_coupe FROM gestion_outils_arete_coupe ORDER BY nom_arete_coupe`
    );

    return result.rows.map((row: any) => ({
      value: row.id_arete_coupe.toString(),
      label: row.nom_arete_coupe,
    }));
  },

  // 📋 Liste "full" (compat ancienne route)
  async findAll() {
    const result = await db.query(`
      SELECT
        o.*,
        f.name AS nom_fabricant,
        fam.nom_famille,
        g.nom_geometrie,
        g.image_path,
        COALESCE(s.quantite, 0) AS quantite_stock,
        (s.id_outil IS NULL) AS stock_absent,
        COALESCE(pending.reserved,0) AS quantite_reservee,
        COALESCE(s.quantite_minimale, 0) AS quantite_minimale,
        (cp.id_outil IS NOT NULL AND s.last_inventory_at IS NULL) AS inventory_required
      FROM gestion_outils_outil o
      LEFT JOIN gestion_outils_fabricant f ON o.id_fabricant = f.id_fabricant
      LEFT JOIN gestion_outils_famille fam ON o.id_famille = fam.id_famille
      LEFT JOIN gestion_outils_geometrie g ON o.id_geometrie = g.id_geometrie
      LEFT JOIN gestion_outils_stock s ON o.id_outil = s.id_outil
      LEFT JOIN (${openReservations}) pending ON pending.id_outil = o.id_outil
      LEFT JOIN gestion_outils_catalogue_provenance cp ON cp.id_outil = o.id_outil
      ORDER BY o.id_outil DESC
    `);

    const media = await resolveOutilMediaMaps(result.rows);
    return result.rows.map((row) => mapOutilListItem(row, media.images, media.documents));
  },

  async getPricingAnalytics(id_outil: number): Promise<OutilPricingResponse> {
    const [historyRows, summaryRows, replenishmentRows] = await Promise.all([
      db.query(
        `
          WITH movement_events AS (
            SELECT
              NULL::int AS id_historique,
              m.id_outil,
              m.id_fournisseur,
              f.nom AS fournisseur_nom,
              m.date_mouvement::text AS date_prix,
              m.prix_unitaire AS prix,
              m.id_mouvement,
              m.quantite,
              m.source,
              m.reason,
              m.note,
              m.affaire_id,
              'movement'::text AS source_table
            FROM gestion_outils_mouvement_stock m
            LEFT JOIN gestion_outils_fournisseur f ON f.id_fournisseur = m.id_fournisseur
            WHERE m.id_outil = $1
              AND m.type_mouvement = 'entrée'
              AND m.id_fournisseur IS NOT NULL
              AND m.prix_unitaire IS NOT NULL
          ),
          history_only AS (
            SELECT
              h.id_historique,
              h.id_outil,
              h.id_fournisseur,
              f.nom AS fournisseur_nom,
              h.date_prix::text AS date_prix,
              h.prix,
              NULL::int AS id_mouvement,
              NULL::int AS quantite,
              NULL::text AS source,
              NULL::text AS reason,
              NULL::text AS note,
              NULL::bigint AS affaire_id,
              'history'::text AS source_table
            FROM gestion_outils_historique_prix h
            LEFT JOIN gestion_outils_fournisseur f ON f.id_fournisseur = h.id_fournisseur
            WHERE h.id_outil = $1
              AND NOT EXISTS (
                SELECT 1
                FROM movement_events me
                WHERE me.id_fournisseur IS NOT DISTINCT FROM h.id_fournisseur
                  AND me.date_prix IS NOT DISTINCT FROM h.date_prix::text
                  AND me.prix IS NOT DISTINCT FROM h.prix
              )
          )
          SELECT *
          FROM movement_events
          UNION ALL
          SELECT *
          FROM history_only
          ORDER BY date_prix ASC NULLS LAST, id_mouvement ASC NULLS LAST, id_historique ASC NULLS LAST
        `,
        [id_outil]
      ),
      db.query(
        `
          WITH supplier_prices AS (
            SELECT m.id_fournisseur, m.prix_unitaire AS prix, m.date_mouvement AS event_date
            FROM gestion_outils_mouvement_stock m
            WHERE m.id_outil = $1
              AND m.type_mouvement = 'entrée'
              AND m.id_fournisseur IS NOT NULL
              AND m.prix_unitaire IS NOT NULL
            UNION ALL
            SELECT h.id_fournisseur, h.prix, h.date_prix
            FROM gestion_outils_historique_prix h
            WHERE h.id_outil = $1
              AND h.id_fournisseur IS NOT NULL
          ),
          ranked AS (
            SELECT
              sp.id_fournisseur,
              f.nom AS fournisseur_nom,
              sp.prix,
              sp.event_date,
              ROW_NUMBER() OVER (PARTITION BY sp.id_fournisseur ORDER BY sp.event_date DESC NULLS LAST) AS rn
            FROM supplier_prices sp
            JOIN gestion_outils_fournisseur f ON f.id_fournisseur = sp.id_fournisseur
          )
          SELECT
            ranked.id_fournisseur,
            ranked.fournisseur_nom,
            COUNT(*)::int AS transactions_count,
            MIN(ranked.prix) AS min_price,
            MAX(ranked.prix) AS max_price,
            ROUND(AVG(ranked.prix)::numeric, 2) AS avg_price,
            MAX(CASE WHEN ranked.rn = 1 THEN ranked.prix END) AS last_price,
            MAX(CASE WHEN ranked.rn = 1 THEN ranked.event_date::text END) AS last_price_date
          FROM ranked
          GROUP BY ranked.id_fournisseur, ranked.fournisseur_nom
          ORDER BY avg_price ASC NULLS LAST, ranked.fournisseur_nom ASC
        `,
        [id_outil]
      ),
      db.query(
        `
          SELECT
            m.id_mouvement,
            m.type_mouvement,
            m.quantite,
            m.date_mouvement::text AS date_mouvement,
            m.commentaire,
            m.utilisateur,
            m.user_id,
            m.reason,
            m.source,
            m.note,
            m.affaire_id,
            m.id_fournisseur,
            f.nom AS fournisseur_nom,
            m.prix_unitaire
          FROM gestion_outils_mouvement_stock m
          LEFT JOIN gestion_outils_fournisseur f ON f.id_fournisseur = m.id_fournisseur
          WHERE m.id_outil = $1
            AND m.type_mouvement = 'entrée'
            AND m.id_fournisseur IS NOT NULL
            AND m.prix_unitaire IS NOT NULL
          ORDER BY m.date_mouvement DESC NULLS LAST, m.id_mouvement DESC
        `,
        [id_outil]
      ),
    ]);

    return {
      history: historyRows.rows.map(mapPriceHistoryEntry),
      supplier_summary: summaryRows.rows.map(mapSupplierSummary),
      replenishments: replenishmentRows.rows.map(mapStockMovement),
    };
  },
};
