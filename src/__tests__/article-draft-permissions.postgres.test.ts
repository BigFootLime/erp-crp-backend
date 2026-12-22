import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import db from "../config/database";
import type { AuditContext } from "../module/pieces-techniques/repository/pieces-techniques.repository";
import { createPieceTechniqueWithReplaySVC } from "../module/pieces-techniques/services/pieces-techniques.service";
import { createPieceTechniqueSchema } from "../module/pieces-techniques/validators/pieces-techniques.validators";
import { repoCreateArticleTx } from "../module/stock/repository/stock-article-lifecycle.repository";
import { createArticleSchema } from "../module/stock/validators/stock.validators";

const enabled = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_ARTICLE_ROLE_TEST === "1"
  && /^postgresql:\/\/[^/]+@127\.0\.0\.1:\d+\/cerp_test$/.test(process.env.DATABASE_URL ?? "");
afterAll(async () => { if (enabled) await db.end(); });

it.skipIf(!enabled)("creates and resumes manufactured articles without UPDATE on the draft marker", async () => {
  const identity = await db.query("SELECT current_database() AS db, inet_server_addr()::text AS ip, current_setting('cluster_name') AS cluster");
  expect(identity.rows[0]).toMatchObject({ db: "cerp_test", ip: "127.0.0.1/32", cluster: expect.stringMatching(/^cerp-(m21b|article-fixture)$/) });
  const audit = { user_id: (await db.query("SELECT id FROM public.users ORDER BY id LIMIT 1")).rows[0].id,
    ip: null, user_agent: null, device_type: null, os: null, browser: null, path: null, page_key: null, client_session_id: null } as AuditContext;

  for (const withDraft of [false, true]) {
    const name = "Fixture " + randomUUID().slice(0, 8);
    const piece = (await createPieceTechniqueWithReplaySVC(createPieceTechniqueSchema.parse({ body: {
      commercial_scope: "CRP", name_piece: name, designation: name, indice_externe: "B", ensemble: true,
    } }).body, audit, randomUUID(), withDraft)).piece;
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE cerp_app");
      expect((await client.query("SELECT has_table_privilege(current_user,'public.article_technical_drafts','UPDATE') AS allowed")).rows[0].allowed).toBe(false);
      const article = await repoCreateArticleTx(client, createArticleSchema.parse({ body: {
        article_category: "fabrique", family_code: "PT", piece_technique_id: piece.id,
        stock_managed: true, lot_tracking: true, unite: "u", is_active: true,
      } }).body, audit);
      if (withDraft) expect(article.id).toBe(piece.article_id);
      const result = await client.query(`SELECT a.id, a.is_active, d.article_id AS marker
        FROM public.articles a LEFT JOIN public.article_technical_drafts d ON d.article_id = a.id
        WHERE a.piece_technique_id = $1`, [piece.id]);
      expect(result.rows).toEqual([{ id: article.id, is_active: true, marker: null }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
}, 30000);
