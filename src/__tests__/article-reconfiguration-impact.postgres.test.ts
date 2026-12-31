import { afterAll, describe, expect, it } from "vitest"
import pool from "../config/database"
import { articleReconfigurationImpact } from "../module/stock/services/article-reconfiguration.service"
import { canArchiveStockArticles } from "../module/stock/stock-article.permissions"

describe("Archivage depuis la revue d’un article", () => {
  it("distingue modification, archivage et sélection de rôle", () => {
    expect(canArchiveStockArticles(null)).toBe(false)
    expect(canArchiveStockArticles({ role: "Achat" })).toBe(false)
    expect(canArchiveStockArticles({ role: "Directeur" })).toBe(true)
    expect(canArchiveStockArticles({ role: "Achat", roles: ["Directeur"] })).toBe(true)
  })
})

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.NODE_ENV === "test"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash
  && process.env.CERP_E2E_ARTICLE_IMPACT_PG === "1"

describe.runIf(isolated)("Impact sur les achats de matière de la base de recette isolée", () => {
  afterAll(async () => { await pool.end() })
  it("compte les versions distinctes, y compris les références inutilisées, sans créer de brouillon", async () => {
    const expected = async () => (await pool.query(`
      SELECT a.id, a.row_version, a.is_active,
             COUNT(DISTINCT b.piece_technique_id) FILTER (WHERE v.statut IS DISTINCT FROM 'OBSOLETE')::int AS affected_pieces,
             COUNT(DISTINCT v.id) FILTER (WHERE v.statut = 'APPLICABLE')::int AS new_drafts,
             COUNT(DISTINCT v.id) FILTER (WHERE v.statut NOT IN ('APPLICABLE','OBSOLETE'))::int AS editable_versions,
             COUNT(b.id)>0 AS has_references
        FROM public.articles a
        LEFT JOIN public.pieces_techniques_achats b ON b.article_id=a.id
        LEFT JOIN public.piece_technique_versions v ON v.id=b.piece_technique_version_id
       WHERE a.article_category='matiere' AND a.is_active
         AND NOT EXISTS (SELECT 1 FROM public.pieces_techniques_nomenclature n WHERE n.child_article_id=a.id)
         AND NOT EXISTS (SELECT 1 FROM public.gamme_operation_finitions f WHERE f.article_id=a.id)
       GROUP BY a.id ORDER BY a.id LIMIT 100
    `)).rows
    const before = await expected()
    expect(before.some(row => row.new_drafts > 0)).toBe(true)
    expect(before.some(row => row.editable_versions > 0)).toBe(true)
    expect(before.some(row => !row.has_references)).toBe(true)
    for (const { id, ...counts } of before) {
      expect(await articleReconfigurationImpact(id, false)).toEqual({ ...counts, can_archive: false })
    }
    expect(await expected()).toEqual(before)
  })
})
