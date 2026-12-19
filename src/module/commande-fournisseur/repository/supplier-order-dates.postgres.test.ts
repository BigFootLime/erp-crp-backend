import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { repoListCommandesFournisseurs } from "./commande-fournisseur.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_COMMERCIAL_LIST_POSTGRES_TEST === "1"
  && url.hostname === "127.0.0.1" && url.pathname === "/cerp_test";
describe.skipIf(!isolated)("Dates fournisseur", () => {
  afterAll(() => pool.end());
  it("distingue le besoin de la date AR et de la livraison sans exposer de prix", async () => {
    const code = "BCF-" + randomUUID().slice(0,8);
    await pool.query(`INSERT INTO public.commande_fournisseur(code,fournisseur_id,date_besoin,date_accuse,date_promesse)
      SELECT $1,id,'2030-01-15','2030-01-08 12:00Z','2030-01-16' FROM public.fournisseurs LIMIT 1`,[code]);
    const list = await repoListCommandesFournisseurs({q:code,page:1,page_size:10,sort:"date_accuse",dir:"asc"},{includePrices:false});
    expect(list.items).toMatchObject([{date_besoin:"2030-01-15", date_accuse:expect.stringContaining("2030-01-08"),
      date_promesse:"2030-01-16",total_ttc:null}]);
  });
});
