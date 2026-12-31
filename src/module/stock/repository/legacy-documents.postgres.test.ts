import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { readLegacyDocuments, appendLegacyDocument } from "./legacy-documents.repository";
import { legacyDocumentCommand } from "../validators/legacy-documents.validators";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  process.env.CERP_OLD_DOCUMENTS_POSTGRES_TEST === "1" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";

describe.skipIf(!isolated)("Dossier de l’ancien stock sur la base de recette jetable", () => {
  afterAll(async () => { await pool.end(); });
  it("retrouve le document d’origine et son auteur, y compris après un double envoi", async () => {
    const actor = (await pool.query("SELECT id, username FROM public.users WHERE username IS NOT NULL LIMIT 1")).rows[0];
    const {id} = (await pool.query(`INSERT INTO public.lots
      (article_id,lot_code,source_scope,stock_scope,origin_stock_scope)
      SELECT article_id,$1,'OLD','OLD','OLD' FROM public.lots LIMIT 1 RETURNING id`,
      ["OLD-UX-" + randomUUID().slice(-10)])).rows[0];
    const addresses = ["https://documents.example.test/dossier/ref%20B.pdf", "\\\\archives\\usinage\\pièce B.pdf"];
    for (const location of addresses) {
      const values = {type:"PLAN", label:"Plan de contrôle B", location, reason:"Lot de recette de l’ancien stock"};
      const command = legacyDocumentCommand.parse({ ...values, idempotencyKey:randomUUID() });
      const replies = await Promise.all([appendLegacyDocument(id,command,actor.id),appendLegacyDocument(id,command,actor.id)]);
      expect(replies[0].id).toBe(replies[1].id);
      expect(replies.filter(r=>r.replayed)).toHaveLength(1);
      const readback = await readLegacyDocuments(id);
      expect(readback.scope).toBe("OLD");
      expect(readback.documents.find(d=>d.id===replies[0].id)).toMatchObject({
        ...values,created_by:actor.id,creator_name:actor.username,
      });
    }
    expect((await readLegacyDocuments(id)).documents).toHaveLength(2);
  });
});
