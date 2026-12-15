import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { money, rate } from "../../../shared/pdf/format-fr";
import { buildInternalCreationSnapshot, type InternalCreationSnapshot } from "../../../shared/authoritative-documents/internal-creation-snapshot";
import { COMMANDE_WORKFLOW_STATUS_LABELS } from "../workflow/commande-client-workflow.definition";
import { internalCommandeComment } from "../domain/commande-public-comment";

const source = fs.readFileSync(path.join(__dirname, "commande-client.repository.ts"), "utf8");
const uploadTransactionSource = fs.readFileSync(path.join(__dirname, "../../../shared/uploads/upload-transaction.ts"), "utf8");
const creationSource = fs.readFileSync(path.join(__dirname, "commande-creation-transaction.repository.ts"), "utf8");
function functionBody(text: string, name: string): string {
  const file = ts.createSourceFile("repository.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: ts.FunctionDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(found).toHaveLength(1);
  expect(found[0]?.body).toBeDefined();
  return found[0]!.body!.getText(file);
}
const productionSource = fs.readFileSync(path.join(__dirname, "../../production/repository/production.repository.ts"), "utf8");
const generationSource = fs.readFileSync(path.join(__dirname, "../../production/repository/production-generation.repository.ts"), "utf8");
const ofCreationPdfSource = fs.readFileSync(path.join(__dirname, "../../production/domain/of-creation-pdf.ts"), "utf8");

describe("commande creation PDF transaction contract", () => {
  it.each([
    ["FERME", "STANDARD", "EUR", "Attente contrôle stock", "Ferme"],
    ["CADRE", "STANDARD", "EUR", "Attente contrôle stock", "Cadre"],
    ["INTERNE", "STANDARD", "EUR", "Attente lancement", "Interne"],
    ["FERME", "SUPPLIER_DROPSHIP", "EUR", "Attente fournisseur", "Ferme"],
    ["FERME", "STANDARD", "USD", "Attente contrôle stock", "Ferme"],
  ])("formats the creation snapshot for %s / %s / %s without changing the order", async (order_type, fulfilment_mode, currency, status, type) => {
    const header = { id: "21", numero: "CMD-21", updated_at: "2026-12-15", order_type, fulfilment_mode, currency,
      total_ht: "117.33", total_ttc: "140.8", remise_globale: currency === "USD" ? "5.0000" : "0" };
    const rows = [[header], [{ ordre: 1, total_ht: "117.33", quantite: 10, unite: "u", delai_interne: "2027-03-29" }],
      [{ montant: "70.40", pourcentage: "50.000" }, { montant: null, pourcentage: null }], []];
    const queued: InternalCreationSnapshot[] = [];
    const body = functionBody(source, "queueCommandeCreationPdf");
    const code = ts.transpileModule(`(async (tx, params) => ${body})(client, input)`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    await runInNewContext(code, {
      client: { query: async () => ({ rows: rows.shift() }) }, input: { commandeId: header.id, actorUserId: null },
      COMMANDE_WORKFLOW_STATUS_LABELS, internalCommandeComment, money, rate,
      buildInternalCreationSnapshot: (data: Parameters<typeof buildInternalCreationSnapshot>[0]) =>
        buildInternalCreationSnapshot(structuredClone(data)),
      queueCreationPdfArchive: async (_tx: unknown, item: { sourceSnapshot: InternalCreationSnapshot }) => queued.push(item.sourceSnapshot),
    });
    expect(queued).toHaveLength(1);
    const archive = queued[0]!;
    const summary = Object.fromEntries(archive.summary.map(item => [item.label, item.value]));
    expect(summary).toMatchObject({ "Statut initial": status, Type: type });
    const line = archive.sections.find(s => s.title === "Lignes de commande")!.table!.rows[0];
    if (order_type === "INTERNE") {
      expect(line).toMatchObject({ date: "2027-03-29" });
      expect(JSON.stringify(archive)).not.toMatch(/€|Total HT|Total TTC|Remise globale|Échéances/);
    } else {
      const symbol = currency === "EUR" ? "€" : currency;
      expect(summary).toMatchObject({ "Total HT": `117,33 ${symbol}`, "Total TTC": `140,80 ${symbol}`, "Remise globale": currency === "USD" ? "5 %" : "0 %" });
      expect(line).toMatchObject({ total: `117,33 ${symbol}` });
      expect(archive.sections.find(s => s.title === "Échéances")!.table!.rows).toMatchObject([
        { percent: "50 %", amount: `70,40 ${symbol}` }, { percent: null, amount: null },
      ]);
    }
    expect(header.total_ttc).toBe("140.8");
  });

  it("queues the sanitized internal snapshot before the create transaction returns", () => {
    // The moved transaction owner must queue the same snapshot before returning;
    // the outer facade still owns commit and the original snapshot serializer.
    const native = functionBody(creationSource, "repoCreateCommandeNativeTx");
    const queue = native.indexOf("await queueCommandeCreationPdf(client");
    const result = native.indexOf("return { id: toInt(commandeId");
    const outer = functionBody(source, "repoCreateCommande");
    const invoke = outer.indexOf("await repoCreateCommandeNativeTx(");
    expect(invoke).toBeGreaterThan(0);
    expect(outer.indexOf("await withUploadTransaction({")).toBeGreaterThan(0);
    expect(outer.indexOf("return { id: created.id };", invoke)).toBeGreaterThan(invoke);
    const transaction = functionBody(uploadTransactionSource, "withUploadTransaction");
    const work = transaction.indexOf("result = await work(client)");
    const commit = transaction.indexOf('await client.query("COMMIT")', work);
    expect(work).toBeGreaterThan(0);
    expect(commit).toBeGreaterThan(work);
    expect(transaction.indexOf("return result;", commit)).toBeGreaterThan(commit);
    expect(source).toContain("queueCommandeCreationPdf,");
    expect(queue).toBeGreaterThan(0);
    expect(queue).toBeLessThan(result);
    expect(source).toContain('documentKind: "CUSTOMER_ORDER_CREATION_SNAPSHOT"');
    expect(source).toContain('idempotencyKey: `commande-client:${header.id}:creation:v1`');
    expect(source).toContain("buildInternalCreationSnapshot");
    expect(source).not.toContain("dc.document_path");
  });

  it("locks only the customer-order row when the snapshot header uses optional joins", () => {
    const snapshotStart = source.indexOf("async function queueCommandeCreationPdf");
    const snapshot = source.slice(snapshotStart, source.indexOf("const header = headerRes.rows[0]", snapshotStart));
    expect(snapshot).toContain("LEFT JOIN public.clients c");
    expect(snapshot).toContain("LEFT JOIN public.adresse_facturation af");
    expect(snapshot).toContain("cc.currency");
    expect(snapshot).toContain("cc.fulfilment_mode");
    expect(snapshot).toContain("FOR UPDATE OF cc");
    expect(snapshot.match(/FOR UPDATE/g)).toHaveLength(1);
  });

  it("derives PDF line positions from the stable line id instead of a non-existent ordre column", () => {
    const snapshotStart = source.indexOf("async function queueCommandeCreationPdf");
    const snapshotEnd = source.indexOf("const toText", snapshotStart);
    const snapshot = source.slice(snapshotStart, snapshotEnd);
    expect(snapshot).toContain("(ROW_NUMBER() OVER (ORDER BY cl.id ASC))::int AS ordre");
    expect(snapshot).toContain("FROM public.commande_ligne cl WHERE cl.commande_id = $1::bigint ORDER BY cl.id ASC");
    expect(snapshot).not.toContain("ordre::int AS ordre");
    expect(snapshot).not.toContain("ORDER BY ordre ASC");
  });

  it("queues manual and generated OF roots inside their transactions, excluding children", () => {
    const manualQueue = productionSource.indexOf("await queueRootOfCreationPdf(client");
    const manualReturn = productionSource.indexOf("return ofId;", manualQueue);
    expect(manualQueue).toBeGreaterThan(0);
    expect(manualQueue).toBeLessThan(manualReturn);
    expect(generationSource).toContain("generated.ofs.filter((of) => of.parent_of_id === null)");
    expect(source).toContain("generatedOfs.filter((of) => of.parent_of_id === null)");
    expect(generationSource).toContain("await queueRootOfCreationPdf(client");
    expect(source).toContain("await queueRootOfCreationPdf(client");
  });

  it("archives clones only after their cloned aggregate is complete and before commit", () => {
    const duplicateStart = source.indexOf("export async function repoDuplicateCommande");
    const duplicate = source.slice(duplicateStart);
    const checkpoints = duplicate.indexOf("await repoEnsureCommandeWorkflowCheckpoints");
    const queue = duplicate.indexOf("await queueCommandeCreationPdf(client");
    const commit = duplicate.indexOf('await client.query("COMMIT")');
    expect(checkpoints).toBeGreaterThan(0);
    expect(queue).toBeGreaterThan(checkpoints);
    expect(queue).toBeLessThan(commit);
  });

  it("covers every lifecycle-created affaire while preserving replay no-op paths", () => {
    const created = (source.match(/await createAffaire\(client/g) ?? []).length;
    const queued = (source.match(/await queueAffaireCreationPdf\(client/g) ?? []).length;
    // One principal and one loop for all delivery groups, plus the two legacy creation paths.
    expect(created).toBe(4);
    expect(queued).toBe(created);
    expect(source).toContain('documentKind: "AFFAIR_CREATION_SNAPSHOT"');
    expect(source).toContain('idempotencyKey: `affaire:${affaire.id}:creation:v1`');
    const launch = functionBody(source, "repoGenerateAffairesFromOrderTx");
    expect(launch).toContain("const launching = !existingLivraisons.length || recoveredInvalidPlanningState");
    expect(launch).toContain('if (launching && orderType !== "INTERNE" && principalAffaireId === null)');
    const replayStart = launch.indexOf('if (orderType !== "INTERNE" && !launching)');
    const groupsStart = launch.indexOf("for (const [index, group] of groups.entries())");
    expect(replayStart).toBeGreaterThan(0);
    expect(groupsStart).toBeGreaterThan(replayStart);
    const replay = launch.slice(replayStart, groupsStart);
    expect(replay).toContain("idempotent_replay: true");
    expect(replay).not.toContain("await createAffaire(");
    expect(replay).not.toContain("await queueAffaireCreationPdf(");
    const groups = launch.slice(groupsStart);
    expect(groups).toContain("await createAffaire(client");
    expect(groups).toContain("await queueAffaireCreationPdf(client");
  });

  it("locks only the generated business rows when creation snapshots use optional client joins", () => {
    const affaireStart = source.indexOf("async function queueAffaireCreationPdf");
    const affaire = source.slice(affaireStart, source.indexOf("const affaire = source.rows[0]", affaireStart));
    expect(affaire).toContain("LEFT JOIN public.clients c");
    expect(affaire).toContain("LEFT JOIN public.commande_client cc");
    expect(affaire).toContain("FOR UPDATE OF a");
    expect(affaire.match(/FOR UPDATE/g)).toHaveLength(1);

    expect(ofCreationPdfSource).toContain("LEFT JOIN public.clients c");
    expect(ofCreationPdfSource).toContain("FOR UPDATE OF o");
    expect(ofCreationPdfSource.match(/FOR UPDATE/g)).toHaveLength(1);
  });
});
