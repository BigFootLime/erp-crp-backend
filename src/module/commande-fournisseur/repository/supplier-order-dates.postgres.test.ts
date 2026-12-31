import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { getExpectedReceiptLines } from "../../receptions/repository/expected-receipts.repository";
import { repoGetCommandeFournisseur, repoListCommandesFournisseurs } from "./commande-fournisseur.repository";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_COMMERCIAL_LIST_POSTGRES_TEST === "1"
  && url.hostname === "127.0.0.1" && url.pathname === "/cerp_test";
describe.skipIf(!isolated)("Dates fournisseur", () => {
  afterAll(() => pool.end());
  it("conserve au millième le même solde que le quai, après annulation partielle", async () => {
    const code = "BCF-" + randomUUID().slice(0,8);
    const order = await pool.query(`INSERT INTO public.commande_fournisseur(code,fournisseur_id,statut,date_envoi)
      SELECT $1,id,'ENVOYEE',now() FROM public.fournisseurs LIMIT 1 RETURNING id`,[code]);
    const id = order.rows[0].id;
    await pool.query(`INSERT INTO public.commande_fournisseur_ligne(commande_id,position,designation,quantite,qty_annulee,unite,prix_unitaire_ht)
      VALUES($1,1,'Rond de test',4.001,4,'m',12.345),($1,2,'Feuille de test',1.125,0,'kg',1.25),($1,3,'Solde annulé',1,1,'kg',0)`,[id]);
    const quai = await getExpectedReceiptLines({orderId:id,page:1,pageSize:20});
    const detail = await repoGetCommandeFournisseur(id,{includePrices:false});
    expect(quai.items.map(l => l.remaining).sort()).toEqual([0.001,1.125]);
    expect(detail.lignes.map(l => l.qty_restante)).toEqual([0.001,1.125,0]);
    for (const line of quai.items) {
      expect(detail.lignes.find(l => l.id === line.id)).toMatchObject({qty_restante:line.remaining, unite:line.unit, prix_unitaire_ht:null});
    }
  });
  it("distingue le besoin de la date AR et de la livraison sans exposer de prix", async () => {
    const code = "BCF-" + randomUUID().slice(0,8);
    await pool.query(`INSERT INTO public.commande_fournisseur(code,fournisseur_id,date_besoin,date_accuse,date_promesse)
      SELECT $1,id,'2030-01-15','2030-01-08 12:00Z','2030-01-16' FROM public.fournisseurs LIMIT 1`,[code]);
    const list = await repoListCommandesFournisseurs({q:code,page:1,page_size:10,sort:"date_accuse",dir:"asc"},{includePrices:false});
    expect(list.items).toMatchObject([{date_besoin:"2030-01-15", date_accuse:expect.stringContaining("2030-01-08"),
      date_promesse:"2030-01-16",total_ttc:null}]);
  });
});
