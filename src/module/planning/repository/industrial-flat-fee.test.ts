import { describe, expect, it, vi } from "vitest";
import { industrialExposureSql } from "./industrial-input.repository";

vi.mock("../../../config/database", () => ({ default: {} }));
// Contract on the projection used by the PDP. PostgreSQL arithmetic is checked
// separately on the isolated batch, without writing a forecast in these tests.
describe("borne financière des commandes du PDP", () => {
  const orders = industrialExposureSql.split("), orders AS (")[1].split("), exposure AS (")[0];
  it("comptabilise une seule prestation tant qu’une pièce au moins reste à recevoir", () => {
    expect(orders).toContain("fee.supplier_order_line_id=l.id AND fee.billing_mode='FLAT_FEE'");
    expect(orders).toContain("WHEN received.qty<fee.qty_planned THEN 1 ELSE 0 END AS qty");
    expect(orders).toContain("h.status<>'CANCELLED' AND x.commande_fournisseur_ligne_id=l.id");
    expect(orders).not.toMatch(/fee\.qty_planned\s*\*|\*\s*fee\.qty_planned/);
    expect(orders).toContain("c.statut IN('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')");
  });
  it("retient le net HT du forfait en euros et bloque la dépense si le prix est inconnu", () => {
    expect(orders).toContain("CASE WHEN c.devise='EUR'");
    expect(orders).toContain("l.quantite=1 AND l.qty_annulee=0");
    expect(orders).toContain("NULLIF(round(round(l.prix_unitaire_ht,2)-round(l.prix_unitaire_ht*l.remise_pct/100.0,2)+l.frais_ht,2),0)");
    expect(industrialExposureSql).toContain("FILTER(WHERE qty>0 AND price IS NULL)>0 THEN NULL");
  });
  it("conserve le reliquat des achats classiques, les articles en périmètre et les contributions de stock et d’encours", () => {
    expect(orders).toContain("WHEN fee.id IS NULL THEN GREATEST(l.quantite-l.qty_annulee-received.qty,0)");
    expect(orders).toContain("WHEN fee.id IS NULL THEN NULLIF(l.prix_unitaire_ht,0)");
    expect(orders).toContain("l.article_id=ANY($1::uuid[])");
    expect(industrialExposureSql).toContain("SELECT * FROM physical UNION ALL SELECT * FROM wip UNION ALL SELECT * FROM orders");
  });
});
