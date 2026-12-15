import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (...parts: string[]) => fs.readFileSync(path.resolve(process.cwd(), ...parts), "utf8");
const body = (source: string, marker: string) => {
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = source.indexOf("\nexport ", start + marker.length);
  return source.slice(start, next === -1 ? source.length : next);
};
const beforeCommit = (source: string, queue: string) => {
  expect(source.indexOf(queue)).toBeGreaterThan(-1);
  expect(source.lastIndexOf("COMMIT")).toBeGreaterThan(source.indexOf(queue));
};

describe("automatic creation PDFs: alternate transaction paths", () => {
  const supplier = read("src/module/commande-fournisseur/repository/commande-fournisseur.repository.ts");
  const replenishment = read("src/module/commande-fournisseur/repository/replenishment-proposal.repository.ts");
  const stock = read("src/module/stock/repository/stock.repository.ts");
  const articleLifecycle = read("src/module/stock/repository/stock-article-lifecycle.repository.ts");
  const historicalOpenings = read("src/module/stock/repository/stock-historical-openings.repository.ts");
  const quotes = read("src/module/devis/repository/devis.repository.ts");

  it("queues supplier PO snapshots after lines/totals/transitions and before the owning transaction commits", () => {
    const normalTx = body(supplier, "export async function repoCreateCommandeFournisseurTx");
    const normalQueue = normalTx.indexOf("queueSupplierPurchaseOrderCreationPdfTx");
    const normalTotals = normalTx.indexOf("recomputeTotauxTx");
    const normalTransition = normalTx.indexOf("insertTransitionRow");
    expect(normalQueue).toBeGreaterThanOrEqual(0);
    expect(normalTotals).toBeGreaterThanOrEqual(0);
    expect(normalTransition).toBeGreaterThanOrEqual(0);
    expect(normalQueue).toBeGreaterThan(normalTotals);
    expect(normalQueue).toBeGreaterThan(normalTransition);
    expect(normalTx).not.toContain('client.query("COMMIT")');
    expect(normalTx).not.toContain('client.query("ROLLBACK")');

    // The normal path delegates the business writes and queue insertion to its
    // transaction helper; its public wrapper owns the COMMIT. Keep both sides
    // of that boundary in the contract so the post-commit snapshot guarantee
    // remains explicit after the helper extraction.
    const normalWrapper = body(supplier, "export async function repoCreateCommandeFournisseur(");
    const normalHelperCall = normalWrapper.indexOf("repoCreateCommandeFournisseurTx(body, audit, client)");
    expect(normalHelperCall).toBeGreaterThanOrEqual(0);
    expect(normalWrapper.lastIndexOf('client.query("COMMIT")')).toBeGreaterThan(normalHelperCall);

    for (const marker of ["export async function repoConfirmPropositions", "export async function repoDuplicateAsDraft"]) {
      const slice = body(supplier, marker);
      const queue = slice.indexOf("queueSupplierPurchaseOrderCreationPdfTx");
      expect(queue).toBeGreaterThan(slice.indexOf("recomputeTotauxTx"));
      expect(queue).toBeGreaterThan(slice.indexOf("insertTransitionRow"));
      expect(slice.lastIndexOf('client.query("COMMIT")')).toBeGreaterThan(queue);
    }
  });

  it("derives the supplier line net amount from deployed columns", () => {
    const snapshotStart = supplier.indexOf("async function buildSupplierPoCreationSnapshot");
    const snapshot = supplier.slice(snapshotStart, supplier.indexOf("const issuer = await readIssuerParty", snapshotStart));
    expect(snapshot).toContain("round(round(l.quantite * l.prix_unitaire_ht, 2) - round(l.quantite * l.prix_unitaire_ht * l.remise_pct / 100, 2) + l.frais_ht, 2)::text AS net_ht");
    expect(snapshot).not.toContain("net_ht::text,");
  });

  it("queues the replenishment conversion snapshot after its transition and before commit", () => {
    const slice = body(replenishment, "export async function repoValidateReplenishmentProposal");
    const queue = slice.indexOf("queueSupplierPurchaseOrderCreationPdfTx");
    expect(queue).toBeGreaterThan(slice.indexOf("commande_fournisseur_transition"));
    expect(slice.lastIndexOf('client.query("COMMIT")')).toBeGreaterThan(queue);
  });

  it("keeps stock creation snapshots on explicit article creation only, excluding OLD historical import", () => {
    const create = body(articleLifecycle, "export async function repoCreateArticle(");
    beforeCommit(create, "queueStockArticleCreationSnapshotTx");
    const historical = body(historicalOpenings, "export async function repoCreateHistoricalImport");
    expect(historical).not.toContain("queueStockArticleCreationSnapshotTx");
    const finish = read("src/module/surface-finish/repository/surface-finish-resolution.repository.ts");
    for (const marker of ["export async function repoConfirmStockFinishArticle", "export async function repoConfirmOperationFinish"]) {
      beforeCommit(body(finish, marker), "queueStockArticleCreationSnapshotTx");
    }
  });

  it("uses the quote creation helper for normal creates and queues revisions after materialized lines/documents/audit/idempotency", () => {
    const normal = body(quotes, "export async function repoCreateDevis");
    expect(normal).toContain("queueDevisCreationPdfTx");
    const revision = body(quotes, "export async function repoReviseDevis");
    const queue = revision.indexOf("queueDevisCreationPdfTx");
    expect(queue).toBeGreaterThan(revision.indexOf("insertDevisDocuments"));
    expect(queue).toBeGreaterThan(revision.indexOf("insertDevisAuditLog"));
    expect(queue).toBeGreaterThan(revision.indexOf("recordDevisIdempotence"));
    expect(queue).toBeLessThan(revision.indexOf("return { ...resultat"));
  });
});
