import pool from "../../../config/database";
import type { GedListFilters, GedListResult } from "../types/ged.types";

type HistoricalSource = "RECEPTION" | "FOURNISSEUR" | "AUTOCONTROLE";

// Keep the module document as the authority for access and content. This index
// exposes titles and links only, never the legacy filesystem path.
const SELECT_BY_SOURCE: Record<HistoricalSource, string> = {
  RECEPTION: `
    SELECT 'RECEPTION' AS source, d.id::text, d.original_name,
      'BL de réception' AS label, concat('/receptions/', r.id) AS open_path,
      d.created_at, d.updated_at
    FROM public.reception_fournisseur_documents d
    JOIN public.receptions_fournisseurs r ON r.id = d.reception_id
    WHERE d.removed_at IS NULL AND d.document_type = 'BON_LIVRAISON'
  `,
  FOURNISSEUR: `
    SELECT 'FOURNISSEUR' AS source, d.id::text, d.original_name,
      COALESCE(NULLIF(d.label, ''), 'Pièce jointe fournisseur') AS label,
      concat('/fournisseurs/', f.id) AS open_path, d.created_at, d.updated_at
    FROM public.fournisseur_documents d
    JOIN public.fournisseurs f ON f.id = d.fournisseur_id
    WHERE d.removed_at IS NULL
  `,
  AUTOCONTROLE: `
    SELECT 'AUTOCONTROLE' AS source, d.id::text, d.original_name,
      concat('Scan d’autocontrôle · ', c.reference) AS label,
      concat('/qualite/controles/', c.id) AS open_path, d.created_at, d.updated_at
    FROM public.quality_autocontrol_capture capture
    JOIN public.quality_control c ON c.id = capture.control_id
    JOIN public.ordres_fabrication o ON o.id = c.of_id
    JOIN public.quality_documents d ON d.id = capture.document_id AND d.entity_id = c.id
    WHERE d.removed_at IS NULL AND d.sha256 = capture.document_sha256
      AND ($1::bigint IS NULL OR o.affaire_id = $1::bigint)
  `,
};

export async function repoListHistoricalFolderDocuments(
  filters: GedListFilters,
  sources: readonly HistoricalSource[],
): Promise<GedListResult> {
  if (!sources.length) return { items: [], total: 0, page: filters.page, page_size: filters.page_size };
  const index = sources.map(source => SELECT_BY_SOURCE[source]).join(" UNION ALL ");
  const q = filters.q?.trim() || null;
  const params = [filters.affaire_id ?? null, q];
  const from = `FROM (${index}) files
    WHERE ($1::bigint IS NULL OR files.source = 'AUTOCONTROLE')
      AND ($2::text IS NULL OR position(lower($2) in lower(concat_ws(' ', files.original_name, files.label))) > 0)`;
  const [count, rows] = await Promise.all([
    pool.query<{ total: number }>(`SELECT count(*)::int AS total ${from}`, params),
    pool.query<{ id: string; source: string; original_name: string; label: string; open_path: string; created_at: string; updated_at: string }>(
      `SELECT id, source, original_name, label, open_path, created_at::text, updated_at::text ${from}
       ORDER BY updated_at DESC NULLS LAST, created_at DESC, source, id
       LIMIT $3 OFFSET $4`,
      [...params, filters.page_size, (filters.page - 1) * filters.page_size],
    ),
  ]);
  return {
    items: rows.rows.map(row => ({
      id: row.id, code: row.source, class_key: row.source, class_label: row.label,
      domain: filters.folder ?? "", title: row.original_name, description: null,
      current_version_id: null, current_original_name: null, current_version_number: null,
      current_version_status: null, versions_count: 0, has_active_hold: false,
      created_at: row.created_at, updated_at: row.updated_at ?? row.created_at,
      archived_at: null, open_path: row.open_path,
    })),
    total: count.rows[0]?.total ?? 0,
    page: filters.page,
    page_size: filters.page_size,
  };
}
