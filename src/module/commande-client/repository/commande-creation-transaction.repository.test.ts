import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { readHistoricalRepositoryFixture } from "../../../__tests__/helpers/historical-repository-fixture";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import path from "node:path";
import ts from "typescript";
import type { CreateCommandeInput } from "../types/commande-client.types";
import { createCommandeCreationRepository, type CommandeCreationRepositoryDependencies } from "./commande-creation-transaction.repository";

const runtimeState = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../entreprises/runtime/company-runtime.config", () => ({
  companyRuntimeConfiguration: () => ({ enabled: runtimeState.enabled, company_id: "company-1" }),
}));

const input: CreateCommandeInput = { client_id: "client-1", code_client: "C1", lignes: [] };

function fixture(customer={status:"client",blocked:false,archived:false}) {
  const calls: string[] = [];
  const query = vi.fn(async (sql: string, _params?: readonly unknown[]) => {
    calls.push(sql);
    if (sql.includes("FROM public.clients WHERE client_id=$1 FOR NO KEY UPDATE")) return { rows:[customer] };
    if (sql.startsWith("SELECT nextval")) return { rows: [{ id: "41" }] };
    if (sql.includes("INSERT INTO commande_client")) return { rows: [{ id: "41" }] };
    return { rows: [] };
  });
  const client = { query } as unknown as PoolClient;
  const dependencies: CommandeCreationRepositoryDependencies<string, { id: string }> = {
    prepareContractCall: vi.fn(async () => "contract"), assertDevisDraftIsFresh: vi.fn(async () => undefined), toInt: (value: unknown) => Number(value),
    generateCommandeCode: vi.fn(async () => "CMD-41"), resolveIntercompanyDeliveryAddress: vi.fn(async () => ({ recipient_name: "Recipient", address_line_1: "1 rue", postal_code: "69000", city: "Lyon" })),
    repoCreateDropshipPurchaseOrderTx: vi.fn(async () => undefined), insertCommandeLignes: vi.fn(async () => [] as number[]), recordContractCall: vi.fn(async () => undefined),
    insertCommandeEcheances: vi.fn(async () => undefined), insertCommandeDocuments: vi.fn(async () => undefined), transitionLinkedDevisArticlesToValide: vi.fn(async () => undefined),
    repoEnsureCommandeWorkflowCheckpoints: vi.fn(async () => undefined), insertCommandeEvent: vi.fn(async () => undefined), notifyWorkflowRole: vi.fn(async () => []), enqueueAppNotificationCreated: vi.fn(async () => undefined), queueCommandeCreationPdf: vi.fn(async () => undefined),
  };
  return { calls, client, dependencies, owner: createCommandeCreationRepository(dependencies), query };
}

describe("commande creation transaction owner", () => {
  it("ignores client totals until lines are stored and keeps the side-effect order on one client", async () => {
    const { calls, client, dependencies, owner, query } = fixture();
    await expect(owner.repoCreateCommandeNativeTx(client, { ...input, total_ht: 12, total_ttc: 14.4 }, 7)).resolves.toEqual({ id: 41, numero: "CMD-41" });
    expect(calls[0]).toContain("FROM public.clients WHERE client_id=$1 FOR NO KEY UPDATE");
    expect(calls[1]).toContain("nextval('public.commande_client_id_seq')");
    expect(calls[2]).toContain("INSERT INTO commande_client");
    const params = query.mock.calls[2]?.[1];
    expect(params).toEqual(expect.arrayContaining([41, "CMD-41", "client-1", "STANDARD"]));
    expect(params?.slice(25, 27)).toEqual([0, 0]);
    expect(vi.mocked(dependencies.insertCommandeLignes).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dependencies.queueCommandeCreationPdf).mock.invocationCallOrder[0]);
    expect(vi.mocked(dependencies.insertCommandeLignes).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dependencies.recordContractCall).mock.invocationCallOrder[0]);
  });
  it.each([
    {status:"inactif",blocked:false,archived:false},
    {status:"client",blocked:true,archived:false},
    {status:"client",blocked:false,archived:true},
  ])("refuses a new order before allocating a number for %j",async customer=>{
    const {client,owner,dependencies,query}=fixture(customer)
    await expect(owner.repoCreateCommandeNativeTx(client,input,7)).rejects.toMatchObject({status:409,code:'ORDER_CLIENT_UNAVAILABLE'})
    await expect(owner.repoCreateCommandeDraftTx(client,input,7,"client_demand")).rejects.toMatchObject({code:'ORDER_CLIENT_UNAVAILABLE'})
    expect(query).toHaveBeenCalledTimes(2)
    expect(dependencies.generateCommandeCode).not.toHaveBeenCalled()
  })
  it("allows an active prospect and does not look up a client for internal stock",async()=>{
    const {owner,client,query}=fixture({status:'prospect',blocked:false,archived:false})
    await owner.repoCreateCommandeNativeTx(client,input,7)
    query.mockClear()
    await owner.repoCreateCommandeNativeTx(client,{...input,client_id:null,order_type:"INTERNE"},7)
    expect(query.mock.calls.some(([sql])=>sql.includes("FROM public.clients"))).toBe(false)
  })
  it.each(["native","draft"])("stores one commercial shipping pair in the %s header and logs its provenance",async flow=>{
    const {query,client,owner,dependencies}=fixture();
    const order={...input,shipping_fee_ht:8.5,shipping_fee_tax_rate_percent:5.5};
    if(flow==="draft")await owner.repoCreateCommandeDraftTx(client,order,7);
    else await owner.repoCreateCommandeNativeTx(client,order,7);
    const [sql,args]=query.mock.calls.find(([text])=>text.includes("INSERT INTO commande_client"))!;
    expect(sql).toMatch(/shipping_fee_ht,\s*shipping_fee_tax_rate_percent/);
    expect(args?.slice(-2)).toEqual([8.5,5.5]);
    expect(args?.length).toBe(flow==="draft"?33:35);
    expect(dependencies.insertCommandeLignes).toHaveBeenCalledWith(client,"41",[],expect.anything());
    expect(dependencies.insertCommandeEvent).toHaveBeenCalledWith(client,expect.objectContaining({
      user_id:7,new_values:expect.objectContaining({shipping_fee_ht:8.5,shipping_fee_tax_rate_percent:5.5})}));
  });
  it("does not persist native side effects when pre-commit freshness fails", async () => {
    const { client, dependencies, owner, query } = fixture();
    vi.mocked(dependencies.assertDevisDraftIsFresh).mockRejectedValueOnce(new Error("DEVIS_DRAFT_STALE"));
    await expect(owner.repoCreateCommandeNativeTx(client, input, 7)).rejects.toThrow("DEVIS_DRAFT_STALE");
    expect(query).toHaveBeenCalledTimes(1); expect(query.mock.calls[0][0]).toContain("FROM public.clients"); expect(dependencies.insertCommandeLignes).not.toHaveBeenCalled();
  });
  it("retains draft transaction policy without notification, documents or creation PDF", async () => {
    const { client, dependencies, owner } = fixture();
    await owner.repoCreateCommandeDraftTx(client, input, 7, "client_demand");
    expect(dependencies.insertCommandeLignes).toHaveBeenCalled(); expect(dependencies.notifyWorkflowRole).not.toHaveBeenCalled(); expect(dependencies.insertCommandeDocuments).not.toHaveBeenCalled(); expect(dependencies.queueCommandeCreationPdf).not.toHaveBeenCalled();
  });
  it("takes the dropship branch before contract persistence and skips checkpoints/notification", async () => {
    const { client, dependencies, owner } = fixture();
    await owner.repoCreateCommandeNativeTx(client, { ...input, fulfilment_mode: "SUPPLIER_DROPSHIP" }, 7);
    expect(dependencies.resolveIntercompanyDeliveryAddress).toHaveBeenCalledWith(client, expect.any(Object)); expect(dependencies.repoCreateDropshipPurchaseOrderTx).toHaveBeenCalled(); expect(dependencies.repoEnsureCommandeWorkflowCheckpoints).not.toHaveBeenCalled(); expect(dependencies.notifyWorkflowRole).not.toHaveBeenCalled();
  });
  it("ignores supplied numero and keeps generated-number/default nullable SQL policy", async () => {
    const { client, owner, query } = fixture();
    await owner.repoCreateCommandeNativeTx(client, { ...input, numero: "CALLER-MUST-NOT-WIN", contact_id: undefined, destinataire_id: undefined, total_ht: undefined, total_ttc: undefined }, 7);
    const params = query.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO commande_client"))?.[1] as unknown[];
    expect(params[1]).toBe("CMD-41"); expect(params).toEqual(expect.arrayContaining([null, 0, "STANDARD"]));
  });
  it("preserves draft cutover versus client-demand statuses and the same client reference", async () => {
    const cutover = fixture(); const demand = fixture();
    await cutover.owner.repoCreateCommandeDraftTx(cutover.client, input, 7, "cutover");
    await demand.owner.repoCreateCommandeDraftTx(demand.client, { ...input, order_type: "INTERNE" }, 7, "client_demand");
    expect(cutover.dependencies.repoEnsureCommandeWorkflowCheckpoints).toHaveBeenCalledWith(cutover.client, 41, "ATTENTE_TECHNIQUE");
    expect(demand.dependencies.repoEnsureCommandeWorkflowCheckpoints).toHaveBeenCalledWith(demand.client, 41, "BROUILLON");
    expect(cutover.dependencies.insertCommandeLignes).toHaveBeenCalledWith(cutover.client, "41", expect.any(Array), expect.any(Object));
  });
  it("keeps helper failure boundaries before and after id allocation", async () => {
    const before = fixture(); vi.mocked(before.dependencies.prepareContractCall).mockRejectedValueOnce(new Error("before-id"));
    await expect(before.owner.repoCreateCommandeNativeTx(before.client, input, 7)).rejects.toThrow("before-id"); expect(before.query).not.toHaveBeenCalled();
    const after = fixture(); vi.mocked(after.dependencies.insertCommandeLignes).mockRejectedValueOnce(new Error("after-id"));
    await expect(after.owner.repoCreateCommandeNativeTx(after.client, input, 7)).rejects.toThrow("after-id");
    expect(after.query).toHaveBeenCalledTimes(3); expect(after.dependencies.recordContractCall).not.toHaveBeenCalled();
  });
  it("requires an actor for dropship only after the shared header and line writes", async () => {
    const { client, dependencies, owner, query } = fixture();
    await expect(owner.repoCreateCommandeNativeTx(client, { ...input, fulfilment_mode: "SUPPLIER_DROPSHIP" }, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(query).toHaveBeenCalledTimes(3); expect(dependencies.repoCreateDropshipPurchaseOrderTx).not.toHaveBeenCalled(); expect(dependencies.recordContractCall).not.toHaveBeenCalled();
  });
  it("keeps CADRE on the regular stock workflow and rejects disabled dropship runtime after header writes", async () => {
    const cadre = fixture(); await cadre.owner.repoCreateCommandeNativeTx(cadre.client, { ...input, order_type: "CADRE" }, 7);
    expect(cadre.dependencies.repoEnsureCommandeWorkflowCheckpoints).toHaveBeenCalledWith(cadre.client, 41, "ATTENTE_STOCK");
    runtimeState.enabled = false; const dropship = fixture();
    await expect(dropship.owner.repoCreateCommandeNativeTx(dropship.client, { ...input, fulfilment_mode: "SUPPLIER_DROPSHIP" }, 7)).rejects.toMatchObject({ code: "INTERCOMPANY_RUNTIME_REQUIRED" });
    expect(dropship.query).toHaveBeenCalledTimes(3); expect(dropship.dependencies.repoCreateDropshipPurchaseOrderTx).not.toHaveBeenCalled();
    runtimeState.enabled = true;
  });
});


function sourceFunction(source: string, fileName: string, name: string) {
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: ts.FunctionDeclaration | ts.FunctionExpression | undefined;
  const visit = (node: ts.Node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  if (!found?.body) throw new Error(`Missing ${name} in ${fileName}`);
  return { ast, node: found, body: found.body.getText(ast) };
}

function normalizeNestedBody(body: string) {
  return body.replace(/\r\n/g, "\n").split("\n").map((line, index) => index === 0 ? line : line.startsWith("  ") ? line.slice(2) : line).join("\n");
}

function creationBinding(source: string) {
  const ast = ts.createSourceFile("facade.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = ast.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find(value => ts.isIdentifier(value.name) && value.name.text === "commandeCreationRepository");
  const initializer = declaration?.initializer;
  if (!initializer || !ts.isCallExpression(initializer) || !ts.isIdentifier(initializer.expression)
    || initializer.expression.text !== "createCommandeCreationRepository") throw new Error("Missing real creation owner binding");
  const binding = initializer.arguments[0];
  if (!binding || !ts.isObjectLiteralExpression(binding)) throw new Error("Missing actual creation dependency object");
  return { ast, binding };
}

// Compare the entire transaction with the original fixture, including the unchanged
// statement digests. Only these exact, individually checked copy edits are allowed.
function withHistoricalLabels(source: string, labels: [string, string][]) {
  for (const [current, original] of labels) {
    if (source.split(current).length !== 2) throw new Error("Missing or repeated order label " + current);
    source = source.replace(current, () => original);
  }
  return source;
}

describe("commande creation mechanical seam proof", () => {
  const repositoryPath = path.join(process.cwd(), "src/module/commande-client/repository/commande-client.repository.ts");
  const ownerPath = path.join(process.cwd(), "src/module/commande-client/repository/commande-creation-transaction.repository.ts");
  const base = readHistoricalRepositoryFixture("commandeClientBeforeCreation");
  const facade = withHistoricalLabels(readFileSync(repositoryPath, "utf8").replace(/\r\n/g, "\n"), [
    ["\"Commande validée. Complétez la préparation technique.\"", "\"Commande validée commercialement — préparation technique à compléter\""],
    ["\"Commande validée. Couverture par contrat interne en attente.\"", "\"Commande validée commercialement — couverture par contrat interne en attente\""],
    ["\"Commande validée. OF prêts à planifier.\"", "\"Commande validée commercialement — OF prêts à planifier\""],
    ["\"Commande interne à la création\"", "\"Commande interne — instantané de création\""],
    ["\"Commande client à la création\"", "\"Commande client — instantané de création\""],
    ["\"Livraison partielle sur stock réservé\"", "\"Livraison partielle — quantité réservée en stock\""],
    ["\"Livraison partielle avec solde à fabriquer\"", "\"Livraison partielle — reliquat à fabriquer\""],
    ["`Création de l’affaire ${", "`Instantané de création — affaire ${"],
    ["\"Reprise sur stock OLD/NEW\"", "\"Complément de reprise — stock OLD/NEW\""],
    ["\"Reprise en fabrication\"", "\"Complément de reprise — fabrication\""],
  ]);
  const owner = withHistoricalLabels(readFileSync(ownerPath, "utf8").replace(/\r\n/g, "\n"), [
    ["\"Commande créée. Preuve d’expédition fournisseur attendue.\"", "\"Commande créée — attente preuve d'expédition fournisseur\""],
    ["\"Commande créée. Vérifiez le stock avant le lancement.\"", "\"Commande créée — contrôle stock et lancement à préparer\""],
    ["\"Commande créée. Vérifiez le dossier technique de l’OF.\"", "\"Commande créée — contrôles techniques à effectuer dans le dossier OF.\""],
  ]);

  it("preserves both transactions with the reviewed pricing, eligibility and returned line ids", () => {
    const shippingEvent="...(input.shipping_fee_ht != null ? {shipping_fee_ht:input.shipping_fee_ht,shipping_fee_tax_rate_percent:input.shipping_fee_tax_rate_percent} : {})";
    for (const name of ["repoCreateCommandeDraftTx", "repoCreateCommandeNativeTx"]) {
      const oldBody = sourceFunction(base, "base.ts", name).body;
      const newBody = sourceFunction(owner, "owner.ts", name).body;
      const expected = oldBody
        .replace(/^( +)await assertDevisDraftIsFresh/m,"$1await assertNewOrderClientTx(client,input.client_id);\n$1await assertDevisDraftIsFresh")
        .replace("input.remise_globale ?? 0, input.total_ht ?? 0, input.total_ttc ?? 0,", 'orderType === "INTERNE" ? 0 : input.remise_globale ?? 0, 0, 0,')
        .replace("input.remise_globale ?? 0,\n      input.total_ht ?? 0,\n      input.total_ttc ?? 0,", 'orderType === "INTERNE" ? 0 : input.remise_globale ?? 0,\n      0, // insertCommandeLignes computes both totals before any snapshot\n      0,')
        .replace("creation_flow_version,delivery_prepayment_requirement)", "creation_flow_version,delivery_prepayment_requirement,shipping_fee_ht,shipping_fee_tax_rate_percent)")
        .replace("$30,$31) RETURNING", "$30,$31,$32,$33) RETURNING")
        .replace('input.creation_flow_version ?? 1, orderType === "INTERNE" ? "NOT_REQUIRED" : input.delivery_prepayment_requirement ?? "NOT_REQUIRED",', '$&\n    input.shipping_fee_ht ?? null, input.shipping_fee_tax_rate_percent ?? null,')
        .replace('cutover_draft: origin === "cutover"', '$&, '+shippingEvent)
        .replace('intercompany_delivery_address\n      )', 'intercompany_delivery_address,\n        shipping_fee_ht, shipping_fee_tax_rate_percent\n      )')
        .replace('$33::jsonb', '$33::jsonb,$34,$35')
        .replace('JSON.stringify(resolvedIntercompanyDeliveryAddress),', '$&\n      input.shipping_fee_ht ?? null, input.shipping_fee_tax_rate_percent ?? null,')
        .replace('statut: initialWorkflowStatus,\n        active_checkpoint:', 'statut: initialWorkflowStatus,\n        '+shippingEvent+',\n        active_checkpoint:')
        .replace('user_id: null,\n    });','user_id: input.shipping_fee_ht != null ? actorUserId : null,\n    });')
        .replace("fulfilment_mode: input.fulfilment_mode,\n    });", 'fulfilment_mode: input.fulfilment_mode,\n      skip_sale_price_reference: orderType === "INTERNE",\n    });')
        .replace("await insertCommandeLignes(", "const lineIds = await insertCommandeLignes(")
        .replace("recordContractCall(client, contractCall, commandeId, input)", "recordContractCall(client, contractCall, commandeId, input, lineIds)")
        .replace("recordContractCall(client,contractCall,commandeId,input)", "recordContractCall(client,contractCall,commandeId,input,lineIds)")
        .replace("numero: numeroForInsert };", "numero: numeroForInsert, ...(input.return_line_ids ? { ligne_ids: lineIds } : {}) };");
      expect(normalizeNestedBody(newBody)).toBe(expected);
    }
  });

  it("retains all unaffected facade statements, public comments, and the actual binding names", () => {
    // The independent list-read owner characterizes these declarations against
    // the same historical facade; creation still protects every other statement.
    // List/detail declarations and the two contract-read imports have separate
    // actual-body/API/comment proofs; creation and workflow owner bodies have
    // their own actual-base proofs, and every other historical statement stays here.
    const excluded = new Set([
      "repoCreateCommandeDraftTx", "repoCreateCommandeNativeTx", "commandeCreationRepository",
      // These writers now reconcile persisted lines or omit commercial
      // fields from internal production. Covered by the PostgreSQL tests.
      "insertCommandeLignes", "repoUpdateCommande", "repoDuplicateCommande", "createInternalContractDraft",
      "CommandeCreationPdfHeader", "queueCommandeCreationPdf",
      "repoListCommandes", "sortColumn", "sortDirection", "buildListWhere", "ListWhere",
      "IncludeFlags", "includeFlags", "repoGetCommande",
      "repoEnsureCommandeWorkflowStatus", "repoApplyCommandeWorkflowMilestone",
      "advanceInternalOrderWorkflowAfterGeneration", "repairLegacyNoOperationPlanningBypass",
      "advanceCustomerOrderWorkflowAfterLaunch", "repoRetireCommandeTechnicalReview",
      "repoEnsureCommandeWorkflowCheckpoints", "repoGetCommandeWorkflow",
      "repoUpdateCommandeWorkflowCheckpoint", "repoRunCommandeWorkflowAction",
      "commandeWorkflowRepository",
      "loadCommandeWorkflowHeader", "prepareStockOnlyCustomerOrderCheckpoints",
      "CommandeWorkflowHeader", "isSupplierDropship", "assertCommercialOnlyDropship",
      "WorkflowCheckpointRow", "checkpointStatusSet", "normalizeCheckpointStatus",
      "mapWorkflowCheckpoint", "checkpointSeedStatus", "loadCommandeWorkflowHeaderWithStatus",
      "loadCommandeWorkflowCheckpoints", "buildWorkflowView", "listUsersForCommandeWorkflowRole",
      "notifyWorkflowRole", "activateNextCheckpoint",
    ]);
    const bindingNames = (name: ts.BindingName): string[] => ts.isIdentifier(name)
      ? [name.text]
      : name.elements.flatMap(element => ts.isBindingElement(element) ? bindingNames(element.name) : []);
    const ownerAst = ts.createSourceFile("workflow-owner.ts", owner, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const ownerNames = new Set<string>();
    const collectOwnerNames = (node: ts.Node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name) {
        ownerNames.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node)) for (const name of bindingNames(node.name)) ownerNames.add(name);
      ts.forEachChild(node, collectOwnerNames);
    };
    collectOwnerNames(ownerAst);
    const facadeAst = ts.createSourceFile("facade.ts", facade, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const facadeImportPaths = new Set(facadeAst.statements
      .filter(ts.isImportDeclaration)
      .map(statement => ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : ""));
    const ownerImportPaths = new Set(ownerAst.statements
      .filter(ts.isImportDeclaration)
      .map(statement => ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : ""));
    const statementTexts = (source: string) => {
      const ast = ts.createSourceFile("facade.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      return ast.statements.filter(statement => {
        if (ts.isFunctionDeclaration(statement) && statement.name && (excluded.has(statement.name.text) || ownerNames.has(statement.name.text))) return false;
        if ((ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && (excluded.has(statement.name.text) || ownerNames.has(statement.name.text))) return false;
        if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(d => bindingNames(d.name).some(name => excluded.has(name) || ownerNames.has(name)))) return false;
        if (ts.isImportDeclaration(statement) && [
          "order-workshop-priority", "order-client-eligibility.repository", "commande-amounts.repository", "commande-public-comment",
          "commande-creation-transaction.repository", "commande-list-read.repository", "commande-detail-read.repository",
          "client-contract-calls.repository", "client-contract-legacy.repository",
          "commande-workflow.repository",
        ].some(moduleName => statement.moduleSpecifier.getText(ast).includes(moduleName))) return false;
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
          && !facadeImportPaths.has(statement.moduleSpecifier.text) && ownerImportPaths.has(statement.moduleSpecifier.text)) return false;
        if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)
          && statement.exportClause.elements.some(element => excluded.has(element.name.text))) return false;
        return true;
      }).map(statement => statement.getText(ast).replace(/\r\n/g, "\n"));
    };
    // The internal stock milestone extends the projection of known statuses.
    // Two existing changes to the delivery-date and workshop-location
    // work. Pin both bodies by name instead of excluding nine declarations
    // from the historical proof or replacing the reference fixture.
    const expectedStatements = statementTexts(
      base.replace("'PRET_LIVRAISON','LIVRE'", "'PRET_LIVRAISON','MIS_EN_STOCK','LIVRE'")
        // The upload wrapper only adds the requested ordered receipt after a successful transaction.
        .replace("let result: { id: number };", "let result: { id: number; ligne_ids?: number[] };")
        .replace("        return { id: created.id };", "        if (created.ligne_ids) return { id: created.id, ligne_ids: created.ligne_ids };\n$&")
        .replace("if(e instanceof ContractCallReplay)return {id:e.commandeId};",
          "if (e instanceof ContractCallReplay) {\n      return e.lineIds ? { id: e.commandeId, ligne_ids: e.lineIds } : { id: e.commandeId };\n    }")
        // The creation receipt now imports the canonical PDF formatters and workflow labels.
        .replace('import { buildInternalCreationSnapshot } from "../../../shared/authoritative-documents/internal-creation-snapshot";',
          '$&\nimport { money, rate } from "../../../shared/pdf/format-fr";')
        .replace("  COMMANDE_WORKFLOW_STATUS_ORDER,", "  COMMANDE_WORKFLOW_STATUS_LABELS,\n$&")
        // Allow only the intentional launch guards and the new component
        // reservation contract. Keep the rest of each writer under comparison.
        .replace('    if (orderType !== "INTERNE" && principalAffaireId === null) {',
          '    // A replay of a launched order, including a split into an additional\n'+
          '    // delivery affair, creates no new stock commitment or manufacturing order.\n'+
          '    if (!existingLivraisons.length || recoveredInvalidPlanningState) {\n'+
          '      await assertNewOrderClientTx(client, clientId);\n    }\n$&')
        .replace("  const refByLine = new Map(refs.map((ref) => [ref.commande_ligne_id, ref] as const));\n  const stockLines = plan.lines.filter", "  await assertNewOrderClientTx(db, header.client_id);\n$&")
        .replace(/    const plan = await computeCommandeAllocationPlan\(client, commandeId\);\n    const requiresConfirmation = [^\n]*\n    const lines = plan.lines;/, "    await assertNewOrderClientTx(client,commande.client_id);\n$&")
        .replace("    if (!livraisonAffaireId) {\n      livraisonAffaireId = await createAffaire(client, {", "    await assertNewOrderClientTx(client,commande.client_id);\n$&")
        .replace("'OF_COMPONENT',$4,$5::bigint,'ACTIVE',$6::uuid,$7::uuid,$8::uuid,", "'OF_COMPONENT',$4::uuid::text,$5::bigint,'ACTIVE',$6::uuid,$7::uuid,$8::uuid,")
        .replace(/ON CONFLICT \(of_component_requirement_id, stock_batch_id\)\s+WHERE status = 'ACTIVE' AND of_component_requirement_id IS NOT NULL AND stock_batch_id IS NOT NULL\s+DO UPDATE SET updated_at = now\(\), updated_by = EXCLUDED.updated_by/,"ON CONFLICT DO NOTHING")
        .replace("if (reservationId) componentReservationIds.push(reservationId);","if (!reservationId) throw new HttpError(409, 'ASSEMBLY_COMPONENT_STOCK_CHANGED', 'Ce composant a déjà été réservé. Relancez l’analyse des besoins.');\n      componentReservationIds.push(reservationId);")
    );
    // The two NEW reservations must validate the chosen physical batch. Remove
    // just those reviewed additions before comparing the prior facade byte for byte.
    const normalizeReturnPosition = (source: string, owner: "candidate" | "allocation", indent: number) => {
      const prefix = " ".repeat(indent);
      const lot = prefix + "lotId: " + owner + ".lot_id,\n";
      const added = lot + prefix + "stockBatchId: " + owner + ".stock_batch_id,\n";
      expect(source.split(added)).toHaveLength(2);
      return source.replace(added, lot);
    };
    // The four locked writers must check cancellation before modifying the order.
    // Compare every other line of their bodies against the same reviewed fixture.
    const guard = "    await assertOrderNotCancelledTx(client, commandeId);\n";
    const editGuard = "    await assertOrderNotCancelledTx(client, id);\n";
    expect(facade.split(guard)).toHaveLength(4);
    expect(facade.split(editGuard)).toHaveLength(2);
    const beforeGuard = facade.split(guard).join("").replace(editGuard, "");
    const physicalComponents = normalizeReturnPosition(beforeGuard, "candidate", 10);
    const actualStatements = statementTexts(normalizeReturnPosition(physicalComponents, "allocation", 8));
    const reviewed: Array<[string,string|null,string|null]> = [
      ["async function assertOrderNotCancelledTx", null, "2cc45ae3b5c131589522a7702755b3d777d969ae7c72f329f501499107b97ffa"],
      // Pin the reviewed client plan migration (b9a26b86) and make-to-order assembly
      // (690e2988). Retired helpers are required in the original fixture only.
      ["import {\n  allocateCompatibleStock,\n} from \"../domain/stock-scope-allocation\";","42dbdc799117eb05dd48f371ddbd8d0c011c39d19c0bcc5e6b461bccb2be1298",null],
      ["async function ensureOfficialPieceFromPreparatory","f1271dee69f6315269eb2071f1a9f47cc117cca40a118f1a9d61caa92d35e6cd","2deed08b06a82d628870d8daca34c9854faa7444baf17f2a446727164b2b33c1"],
      ["async function selectCommandeLineRefs","7a3ad5d85589efdca306fbc9d96f353d7df823bb7dfb08f53ea52d976409cd68","a7b2960ceb09c47ee8545f7231095d829d5129897625e63bc567b3c3e940637a"],
      ["export type CommandeStockAnalysisLine","ef737b2347c7cc07c97a4f1c551eb4f657ce5262a1890b3b1f91a2073047fd7a","35405a0f626048ad5f40a522e5a434c106c23c546d44c889afaed77416507a0e"],
      ["async function computeCommandeStockAnalysis","a7f2257d2f3672fa5eab77ea95c7935c7b5ee0b1eaf59ba1557e73ec403c00b2","57e4f7ad592b7fc377a51646185c3173dee02aa69ce14938e489aab76fe7bc07"],
      ["type ScopedDeliveryStockCandidate","eafd8b0659dc5535ff432b10a452cf437b1a6418b547b87ffb07c644054e3940","781e7cd26e6e910ade6edcadf2e9af17f68f0ed450539bd7e1fc61b099f5e106"],
      ["type PlannedDeliveryAllocation","2aa8aba7cf7dc2c942f246917061af8486ee4e590e2b40f90f4da3169de8d3a8",null],
      ["function planDeliveryAllocations","851c75a7dbc76b1683d5c7f98670a4d988430b6745e54cabcb9551196ea1be8e",null],
      ["async function buildNativeRemainderPlanTx","ca1cabaca9bce1d2c79fdf96bdb03899a807066115d87f266b7a5c0832c3b4ee","141fb4c5a04519bba39dd2f1837688128b4e6e9facaf06196e7f452a54742b08"],
      ["import {allocatePlans,checkOrderPlans,readAllowances,type Allowance} from \"../domain/plan-allocation\";",null,"ccd5d107acd65279785e85abeb85c33d6ade758289c0d56caa5fc0b5244378b3"],
      // Account for held return stock in both the stock-level and the delivery-batch queries.
      ["import { RETURN_AWARE_STOCK_SQL } from \"../../stock/repository/customer-return-availability.sql\";",null,"ffd7b46745bf0e6529ffc3ab293e8062a7fc681860892379f9a1cfa7b0b0ca03"],
      ["async function loadAvailableQtyByArticle","f1a6548e9157e26a5a25edf82c8300adb48f8fc3db78bb00f9e504b49706201a","659a4642d0e2ecbba256928d70bcc0695c2a554d56229dcac4be0e0db73454c4"],
      ["async function loadScopedDeliveryStockCandidates","ee4dcfb6cca60d1bd7ae5a0cbea4d685fc07a207e07f73794fa13b0ba4ec945b","01f3e2345419d13621c2f023b6ce1622ff0bb300fcacc06807c5b7138efa7405"],
      ["import { deliveryStrategy, describeDelivery, planDeliveryGroups } from \"../domain/commande-delivery-groups\";", null, "965356a94abc45a091af57768de4aaa2d9e962074215ed76d15a2e363b15c9b8"],
      ["async function listCommandeToAffaireMappings", "eee7ff1632d32bcd9370ca0576774300958279c4c68ced20fc07c32efff89acd", "21fdce06fdd1edd687fbf836649f8081f692283b6e708bf0d7f183367147fc98"],
      ["async function readLaunchDeliveries", null, "42a846fa787e5fb97143d8eb903bca4d7681ec3a15380c249a56457ea5eba348"],
      ["async function analyzeCommandeStockTx", "e00c407dbf9d8ed7cacaeeed12ff12679760fcf92930c7817c6e7ce1303b5f7f", "7f85312c73d9484b9af9de93100239fca2abdacb9f48eabe1eb0edb18ae8cdfa"],
      ["export async function repoGenerateAffairesFromOrderTx", "daf99cff55a1fe8937d52a27182be33e22b70502b1918a18271b38bb384036c8", "afc872f94833bc76a4eefe2ce8e72ca28a7811ed64fce95f88a1a6015bd26444"],
      ["export async function reserveCommandeStockForLaterDelivery", "4ddbcae54e399fff60e21889081bedcd8d72ffc8a66fb41c472638e0b510e7b0", "61c83fc0f1d70e95efad24123083022aa1219ac53bcd64d7abff7f1e2e2b5b3d"],
      ["export async function reuseRecoveredCommandeStockReservations", "675acff4e0314b139bb493dd3e9a5799108e6481d6e771fdee8677c99b5ce5b7", "6bdc6bbc176711de0be47c07ba2ee9bbe2d544e2391c51177e214d86e9fd974a"],
      ["type AllocationUpsertInput =", "8df27cf1ca914b1a67b037917aa0fee751446a665f014977b8b04f236b87789a", "9715e0f7558bff3c2e0e822e9fe0c746089c46995358e4c95b835ab5e29e6a53"],
      ["async function upsertCommandeAllocations", "dbff45678db5c5f971ae2916a92199fdaa6cc82ab734e49b92ccd60c24654ed8", "dd615d96bcef76767ea57058ca2c7dbbfc9b670575292195b1b6c9ad65907a99"]
    ];
    const compare = (statements:string[],version:1|2) => {
      const normalized = [...statements];
      for(const row of reviewed){
        const index=normalized.findIndex(text=>text.startsWith(row[0]));
        const hash=index<0 ? null : createHash("sha256").update(normalized[index]).digest("hex");
        expect(hash,row[0]).toBe(row[version]);
        if(index<0)continue;
        if(row[1]===null||row[2]===null)normalized.splice(index,1);
        else normalized[index]=row[0];
      }
      return normalized;
    };
    expect(compare(actualStatements,2)).toEqual(compare(expectedStatements,1));
    for (const comment of ["Cutover-only transaction primitive.", "The ordinary customer-order creation writes, joined to the caller's transaction.", "@deprecated compatibility name for data-cutover callers."]) expect(facade).toContain(comment);
    const { binding } = creationBinding(facade);
    const names = binding.properties.map(property => {
      if (!ts.isShorthandPropertyAssignment(property) && !ts.isPropertyAssignment(property)) throw new Error("Unexpected creation dependency spread");
      if (!ts.isIdentifier(property.name)) throw new Error("Creation dependency must retain its original name");
      return property.name.text;
    });
    expect(names).toEqual(["prepareContractCall", "assertDevisDraftIsFresh", "toInt", "generateCommandeCode", "resolveIntercompanyDeliveryAddress", "repoCreateDropshipPurchaseOrderTx", "insertCommandeLignes", "recordContractCall", "insertCommandeEcheances", "insertCommandeDocuments", "transitionLinkedDevisArticlesToValide", "repoEnsureCommandeWorkflowCheckpoints", "insertCommandeEvent", "notifyWorkflowRole", "enqueueAppNotificationCreated", "queueCommandeCreationPdf"]);
    expect(facade).toMatch(/return commandeCreationRepository\.repoCreateCommandeNativeTx\(client, input, actorUserId, documents, movedDocuments\);/);
    expect(owner).not.toContain("commande-client.repository");
  });

  it("looks up imported helpers only on invocation when initializing the actual facade binding", async () => {
    const original = fixture();
    const initialized: { repository?: typeof original.owner } = {};
    const reads: string[] = [];
    const sandbox = { ...original.dependencies, createCommandeCreationRepository, initialized };
    for (const name of ["generateCommandeCode", "repoCreateDropshipPurchaseOrderTx", "enqueueAppNotificationCreated"] as const) {
      Object.defineProperty(sandbox, name, {
        get: () => { reads.push(name); return original.dependencies[name]; },
      });
    }
    const { ast, binding } = creationBinding(facade);
    const code = ts.transpileModule(`initialized.repository = createCommandeCreationRepository(${binding.getText(ast)});`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    runInNewContext(code, sandbox);
    expect(initialized.repository).toBeDefined();
    expect(reads).toEqual([]);
    expect(original.dependencies.generateCommandeCode).not.toHaveBeenCalled();
    await initialized.repository!.repoCreateCommandeDraftTx(original.client, input, 7);
    expect(reads).toEqual(["generateCommandeCode"]);
    expect(original.dependencies.generateCommandeCode).toHaveBeenCalledOnce();
  });
});
