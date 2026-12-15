import { describe, expect, it } from "vitest";

import { listFacturesQuerySchema } from "../validators/factures.validators";
import { buildListWhere } from "./factures.repository";

describe("#469 invoice list historical filters", () => {
  it("filters unknown historical rows through document_status=LEGACY", () => {
    const filters = listFacturesQuerySchema.parse({ statut: "LEGACY" });
    expect(buildListWhere(filters, false)).toEqual({
      whereSql: "WHERE f.document_status = 'LEGACY'",
      values: [],
    });
  });

  it("filters a supported historical value through the untouched legacy projection", () => {
    const filters = listFacturesQuerySchema.parse({ statut: "emise" });
    const built = buildListWhere(filters, false);
    expect(built.whereSql).toBe("WHERE f.statut = $1");
    expect(built.values).toEqual(["emise"]);
  });

  it.each(["DRAFT", "CANCELLED"] as const)(
    "filters canonical %s rows through document_status",
    (status) => {
      const filters = listFacturesQuerySchema.parse({ statut: status });
      const built = buildListWhere(filters, false);
      expect(built.whereSql).toBe("WHERE f.document_status = $1");
      expect(built.values).toEqual([status]);
    }
  );
});

describe("Choix d’une facture émise", () => {
  it("propose un avoir même après un règlement intégral ou partiel", () => {
    const filters = listFacturesQuerySchema.parse({ purpose: "CREDIT" });
    expect(buildListWhere(filters, true).whereSql).toBe("WHERE f.document_status = 'ISSUED'");
  });

  it("limite le paiement aux documents émis qui ont un solde", () => {
    const filters = listFacturesQuerySchema.parse({ purpose: "PAYMENT", q: "F-04" });
    const sql = buildListWhere(filters, true);
    expect(sql.whereSql).toContain("f.document_status = 'ISSUED'");
    expect(sql.whereSql).toContain("f.settlement_status IN ('UNPAID', 'PARTIALLY_PAID')");
    expect(sql.values).toEqual(["%F-04%"]);
  });

  it("conserve le filtre historique des factures émises sans règlement", () => {
    const filters = listFacturesQuerySchema.parse({ statut: "ISSUED" });
    expect(buildListWhere(filters, false).whereSql).toContain("f.settlement_status = 'UNPAID'");
    expect(listFacturesQuerySchema.safeParse({ purpose: "ALL" }).success).toBe(false);
  });
});
