import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import pool from "../../../config/database";
import { archiveArticleWithinTransaction } from "./stock-article-lifecycle.repository";

const url = new URL(process.env.DATABASE_URL || "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_PLAN_TEST === "1" &&
  url.hostname === "127.0.0.1" && url.pathname === "/cerp_test" && url.username === "cerp_e2e";

it.runIf(isolated)("protects open orders using their latest history without a header status", async () => {
  const tx = await pool.connect();
  try {
    expect((await tx.query("SELECT current_database() AS db, inet_server_port() AS port, current_user AS role")).rows[0])
      .toEqual({ db: "cerp_test", port: Number(url.port || 5432), role: "cerp_e2e" });
    await tx.query("BEGIN");
    await tx.query("SET LOCAL lock_timeout = '1s'");
    // The local legacy bootstrap still has a column missing on the canonical schema.
    const header = await tx.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='commande_client' AND column_name='statut'");
    if (header.rowCount) await tx.query("ALTER TABLE public.commande_client RENAME COLUMN statut TO unused_fixture_statut");
    const actor = (await tx.query("SELECT id FROM public.users ORDER BY id LIMIT 1")).rows[0].id;
    const piece = randomUUID(), article = randomUUID(), ref = "P22-" + piece.slice(0, 8);
    await tx.query(`INSERT INTO public.pieces_techniques
      (id,root_piece_technique_id,version_number,name_piece,code_piece,designation,statut)
      VALUES ($1,$1,1,$2,$2,$2,'DRAFT')`, [piece, ref]);
    const row = (await tx.query(`INSERT INTO public.articles
      (id,root_article_id,code,designation,family_code,version_number,plan_index,status,article_type,article_category,
       unite,stock_managed,lot_tracking,commercial_scope,piece_technique_id,is_active,created_by,updated_by)
      VALUES ($1,$1,$2,$2,'PT',1,1,'VALIDE','PIECE_TECHNIQUE','fabrique','u',true,true,'CRP',$3,true,$4,$4)
      RETURNING row_version`, [article, ref, piece, actor])).rows[0];
    await tx.query("UPDATE public.pieces_techniques SET article_id=$2 WHERE id=$1", [piece, article]);
    const order = (await tx.query(`INSERT INTO public.commande_client(numero,client_id,order_type)
      SELECT $1,client_id,'FERME' FROM public.clients LIMIT 1 RETURNING id`, [ref])).rows[0].id;
    await tx.query("INSERT INTO public.commande_ligne(commande_id,piece_technique_id,quantite) VALUES($1,$2,1)", [order, piece]);
    const archive = () => archiveArticleWithinTransaction(tx, article,
      { expected_row_version: row.row_version, archive_piece_id: piece, visa: true, reason: "Test P22" },
      { user_id: actor, ip: null, user_agent: null, device_type: null, os: null, browser: null, path: null, page_key: null, client_session_id: null });
    const record = (status: string, date: string) => tx.query(`INSERT INTO public.commande_historique
      (commande_id,user_id,nouveau_statut,date_action) VALUES ($1,$2,$3,$4)`, [order, actor, status, date]);
    await expect(archive()).rejects.toMatchObject({ code: "ARTICLE_IN_USE" });
    await record("EN_PRODUCTION", "2026-01-02");
    await record("ANNULE", "2026-01-01");
    await expect(archive()).rejects.toMatchObject({ code: "ARTICLE_IN_USE" });
    await record("FACTURE", "2026-01-02");
    await expect(archive()).resolves.toBe(true);
    expect((await tx.query("SELECT count(*)::int AS n FROM public.commande_historique WHERE commande_id=$1", [order])).rows[0].n).toBe(3);
  } finally {
    try { await tx.query("ROLLBACK"); } finally { tx.release(); }
  }
});
