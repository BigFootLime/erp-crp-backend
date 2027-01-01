import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { swaggerSpec } from "../../../swagger/swagger";
import { createCommandeBodySchema } from "../validators/commande-client.validators";
import { recordContractCall, type ContractCallContext } from "./commande-contract-call.repository";
import { repoCreateCommande, repoUpdateCommande } from "./commande-client.repository";

const db = vi.hoisted(() => ({ query: vi.fn(), reconcile: vi.fn(), release: vi.fn(), price: vi.fn() }));
vi.mock("../../../config/database", () => ({
  default: { connect: async () => ({ query: db.query, release: db.release }), query: db.reconcile },
}));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({ repoInsertAuditLog: vi.fn() }));
vi.mock("../../../shared/realtime/realtime-outbox.service", () => ({ enqueueEntityChanged: vi.fn() }));
vi.mock("../../stock/repository/article-sale-price.repository", () => ({
  applyOrderLineSalePriceTx: db.price,
}));
// Keep the real multipart transaction, line writers, pricing validation, contract and receipt paths.
// Substitute only unrelated services which generate codes, documents and notifications.
vi.mock("./commande-creation-transaction.repository", async (importOriginal) => {
  const owner = await importOriginal<typeof import("./commande-creation-transaction.repository")>();
  return {
    ...owner,
    createCommandeCreationRepository: (deps: Parameters<typeof owner.createCommandeCreationRepository>[0]) =>
      owner.createCommandeCreationRepository({
        ...deps,
        generateCommandeCode: async () => "CMD-TEMOIN",
        notifyWorkflowRole: async () => [],
        queueCommandeCreationPdf: async () => undefined,
        repoEnsureCommandeWorkflowCheckpoints: async () => undefined,
      }),
  };
});

const revision = "2026-12-15 13:00:27.569225+00";
const articleId = "22000000-0000-4000-8000-000000000001";
const bindingA = "32000000-0000-4000-8000-000000000001";
const bindingB = "32000000-0000-4000-8000-000000000002";
const line = { article_id: articleId, designation: "Pièce témoin", quantite: 1, prix_unitaire_ht: 10, delai_client: "2027-01-20" };
const input = {
  creation_flow_version: 2, save_intent: "DRAFT", date_commande: "2026-12-15",
  order_type: "FERME", client_id: "TEST", code_client: "ESSAI", lignes: [line, { ...line, delai_client: "2027-02-20" }],
};
const order = (options: Record<string, unknown> = {}) => createCommandeBodySchema.parse({ ...input, ...options });
const statements = () => db.query.mock.calls.map(([sql]) => String(sql).trim());
const writes = () => db.query.mock.calls.filter(([sql]) => String(sql).includes("WITH updated_line AS"));
function database(options: { returned?: string[]; replay?: string; omitBinding?: boolean; commitLost?: boolean } = {}) {
  const returned = [...(options.returned ?? ["73", "57"])];
  db.query.mockImplementation(async (sql: string, args?: unknown[]) => {
    if (sql === "COMMIT" && options.commitLost) throw new Error("ACK_LOST");
    if (sql.includes("SELECT request_hash,commande_id::text")) {
      return { rows: options.replay ? [{ request_hash: options.replay, commande_id: "20" }] : [] };
    }
    if (sql.includes("SELECT binding.contract_line_id::text")) {
      expect(args?.slice(0, 2)).toEqual([20, 7]);
      return { rows: [
        { contract_line_id: bindingB, commande_ligne_id: "57" },
        ...(options.omitBinding ? [] : [{ contract_line_id: bindingA, commande_ligne_id: "73" }]),
      ] };
    }
    if (sql.includes("FROM public.clients WHERE client_id")) return { rows: [{ status: "client", blocked: false, archived: false }] };
    if (sql.includes("FROM commande_client") && sql.includes("FOR UPDATE")) {
      expect(sql).toContain("updated_at::text AS updated_at");
      return { rows: [{ numero: "CMD-TEMOIN", client_id: "TEST", order_type: "FERME", creation_flow_version: 2, updated_at: revision }] };
    }
    if (/nextval\('public.commande_client_id_seq'|INSERT INTO commande_client \(|UPDATE commande_client\s+SET/.test(sql)) {
      return { rows: [{ id: "20" }] };
    }
    if (sql.includes("AS has_fulfillment_links")) return { rows: ["57", "73"].map(id => ({
      id, article_id: articleId, quantite: 1, has_fulfillment_links: false,
    })) };
    if (sql.includes("AS commande_client_eligible")) return { rows: [{
      article_id: articleId, article_code: "PT", article_unite: "u", piece_technique_id: null, commande_client_eligible: true,
    }] };
    if (sql.includes("WITH updated_line AS")) {
      expect(sql).toContain("AND id = $28::bigint");
      expect(sql).toContain("WHERE $28::bigint IS NULL");
      return { rows: returned.length ? [{ id: returned.shift() }] : [] };
    }
    return { rows: [] };
  });
}
beforeEach(() => {
  db.query.mockReset();
  db.release.mockReset();
  db.price.mockReset().mockResolvedValue({ reference_price: 10, reference_source: null, decision: "KEEP", history_id: null });
  db.reconcile.mockReset();
  database();
});

describe("R75-003 • Reçu des lignes saisies", () => {
  it("transmet le prix relu au contrôle sous verrou, sans le propager aux autres lignes", async () => {
    const reviewed = { ...line, reference_price_decision: "OVERWRITE", expected_reference_price: 27.1234 };
    await repoCreateCommande(order({ lignes: [reviewed, input.lignes[1]] }), [], 7);
    expect(db.price.mock.calls[0]?.[1]).toMatchObject({ decision: "OVERWRITE", expected_reference_price: 27.1234 });
    expect(db.price.mock.calls[1]?.[1].expected_reference_price).toBeUndefined();
    for (const value of [-1, "0.001", null, Infinity]) {
      expect(() => order({ lignes: [{ ...reviewed, expected_reference_price: value }] })).toThrow();
    }
  });

  it("restitue au POST les deux RETURNING en ordre de saisie malgré un article commun", async () => {
    await expect(repoCreateCommande(order({ return_line_ids: true }), [], 7)).resolves.toEqual({ id: 20, ligne_ids: [73, 57] });
    expect(writes().map(([, args]) => args[27])).toEqual([null, null]);
    expect(statements().at(-1)).toBe("COMMIT");
  });

  it("rattache le PATCH aux ids persistés lors d’une insertion entre deux lignes réordonnées", async () => {
    database({ returned: ["73", "94", "57"] });
    const data = order({ return_line_ids: true, expected_updated_at: revision,
      lignes: [{ ...line, id: 73 }, line, { ...line, id: 57 }] });
    await expect(repoUpdateCommande("20", data, [], 7)).resolves.toEqual({ id: 20, ligne_ids: [73, 94, 57] });
    expect(writes().map(([, args]) => args[27])).toEqual([73, null, 57]);
    expect(statements().some(sql => sql.startsWith("DELETE FROM commande_ligne"))).toBe(false);
    expect(statements().at(-1)).toBe("COMMIT");
  });

  it.each([undefined, false])("préserve le reçu historique de création et de modification (%s)", async flag => {
    await expect(repoCreateCommande(order({ return_line_ids: flag }), [], 7)).resolves.toEqual({ id: 20 });
    database();
    const update = order({ return_line_ids: flag, lignes: [{ ...line, id: 73 }, { ...line, id: 57 }] });
    await expect(repoUpdateCommande("20", update, [], 7)).resolves.toEqual({ id: 20 });
  });

  it("refuse les jetons périmés avant écriture, même à une microseconde près", async () => {
    await expect(repoUpdateCommande("20", order({ expected_updated_at: "2026-12-15 13:00:27.569224+00" }), [], 7))
      .rejects.toMatchObject({ status: 409, code: "COMMANDE_PREVIEW_STALE" });
    expect(statements()).toEqual(["BEGIN", expect.stringContaining("FOR UPDATE"), expect.stringContaining("commercial_order_cancellations"), "ROLLBACK"]);
  });

  it.each([{ expected_updated_at: "" }, { expected_updated_at: null }, { return_line_ids: "true" }])(
    "rejette les options non conformes %j", patch => {
      expect(createCommandeBodySchema.safeParse({ ...input, ...patch }).success).toBe(false);
    },
  );

  it.each([
    { ids: [57, 57], code: "COMMANDE_LINE_ID_DUPLICATE" }, { ids: [73, 49], code: "COMMANDE_LINE_ID_INVALID" },
  ])("conserve le refus des ids répétés ou étrangers $code", async ({ ids, code }) => {
    const data = order({ return_line_ids: true, lignes: ids.map(id => ({ ...line, id })) });
    await expect(repoUpdateCommande("20", data, [], 7)).rejects.toMatchObject({ code });
    expect(writes()).toHaveLength(0);
    expect(statements().at(-1)).toBe("ROLLBACK");
  });

  it.each([{ returned: ["73"] }, { returned: ["73", "45"] }, { returned: ["73", "9007199254740992"] }])(
    "n’émet aucun reçu si un RETURNING est absent ou incohérent ($returned)", async ({ returned }) => {
      database({ returned });
      const data = order({ return_line_ids: true, lignes: [{ ...line, id: 73 }, { ...line, id: 57 }] });
      await expect(repoUpdateCommande("20", data, [], 7)).rejects.toThrow();
      expect(statements().at(-1)).toBe("ROLLBACK");
    },
  );

  it("conserve le reçu si la confirmation du COMMIT est perdue et la transaction reconnue", async () => {
    database({ commitLost: true });
    db.reconcile.mockResolvedValueOnce({ rows: [{ committed: true }] });
    await expect(repoCreateCommande(order({ return_line_ids: true }), [], 7)).resolves.toEqual({ id: 20, ligne_ids: [73, 57] });
    expect(db.reconcile).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(2);
  });
});

describe("R75-003 • Rejeu et ordre des liens du contrat", () => {
  const request = order({
    client_contract_call: { contract_id: articleId, expected_version: 1, idempotency_key: bindingA },
    lignes: [{ ...line, client_contract_line_id: bindingA }, { ...line, client_contract_line_id: bindingB }],
  });
  const historicalHash = createHash("sha256").update(JSON.stringify({ input: request, files: [] })).digest("hex");

  it("restitue les identifiants par ligne de contrat pendant le rejeu, même sur une ancienne empreinte", async () => {
    database({ replay: historicalHash });
    await expect(repoCreateCommande({ ...request, return_line_ids: true }, [], 7)).resolves.toEqual({ id: 20, ligne_ids: [73, 57] });
    expect(statements().at(-1)).toBe("ROLLBACK");
    expect(statements().some(sql => /^(UPDATE|INSERT|DELETE)/i.test(sql))).toBe(false);
    expect(db.query.mock.calls.find(([sql]) => sql.includes("SELECT binding.contract_line_id"))?.[1])
      .toEqual([20, 7, bindingA]);
  });

  it("préserve le rejeu historique sans demander les liens supplémentaires", async () => {
    database({ replay: historicalHash });
    await expect(repoCreateCommande(request, [], 7)).resolves.toEqual({ id: 20 });
    expect(statements().some(sql => sql.includes("SELECT binding.contract_line_id"))).toBe(false);
  });

  it("ne transforme pas un conflit métier en rejeu", async () => {
    database({ replay: historicalHash });
    await expect(repoCreateCommande({ ...request, code_client: "AUTRE", return_line_ids: true }, [], 7))
      .rejects.toMatchObject({ status: 409, code: "CONTRACT_CALL_KEY_CONFLICT" });
    expect(statements().at(-1)).toBe("ROLLBACK");
  });

  it("refuse un reçu partiel du contrat", async () => {
    database({ replay: historicalHash, omitBinding: true });
    await expect(repoCreateCommande({ ...request, return_line_ids: true }, [], 7))
      .rejects.toMatchObject({ status: 409, code: "CONTRACT_CALL_LINE_MISMATCH" });
    expect(statements().at(-1)).toBe("ROLLBACK");
  });

  it("utilise le RETURNING pour les deux liaisons, indépendamment de l’ordre de relecture", async () => {
    const context = {
      id: bindingB, contract: { id: articleId, client_id: "TEST", version: 1 }, actor: 7,
      key: bindingA, hash: historicalHash, allocations: [],
      lines: [bindingA, bindingB].map((id, index) => ({
        index, contractLine: { id, replenishment_qty: 1 },
        article: { article_id: articleId, piece_technique_version_id: articleId, unit_id: articleId },
      })),
    } as unknown as ContractCallContext;
    const query = vi.fn(async (sql: string, _args: unknown[]) => {
      if (sql.includes("FROM public.commande_ligne")) return { rows: ["57", "73"].map(id =>
        ({ id, article_id: articleId, piece_technique_version_id: articleId })) };
      return { rows: [{ id: bindingA }] };
    });
    await recordContractCall({ query } as unknown as PoolClient, context, "20", request, [73, 57]);
    expect(query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO public.client_contract_call_lines"))
      .map(([, args]) => args.slice(2, 4))).toEqual([[bindingA, "73"], [bindingB, "57"]]);
  });
});

describe("R75-003 • Contrat public de l’assistant", () => {
  const paths = swaggerSpec.paths as Record<string, Record<string, {
    security: unknown[]; description: string; responses: Record<string, unknown>; requestBody: unknown;
  }>>;
  it.each([["/commandes", "post", "201"], ["/commandes/{id}", "patch", "200"]])(
    "décrit les options du JSON multipart pour %s", (path, method, status) => {
      const operation = paths[path][method];
      expect(operation.security).toEqual([{ bearerAuth: [] }]);
      expect(operation.requestBody).toMatchObject({
        required: true, content: { "multipart/form-data": { schema: { required: ["data"], properties: {
          data: { type: "string", "x-cerp-save-options": { return_line_ids: { type: "boolean", default: false },
            ...(method === "patch" ? { expected_updated_at: { type: "string" } } : {}) } },
        } } } },
      });
      expect(operation.responses[status]).toMatchObject({ content: { "application/json": { schema: {
        required: ["id"], properties: { id: { type: "integer" }, ligne_ids: { type: "array", items: { type: "integer" } } },
      } } } });
      if (method === "patch") expect(operation.responses["409"]).toMatchObject({ description: expect.stringContaining("COMMANDE_PREVIEW_STALE") });
    },
  );
  it("documente l’empreinte et le refus lorsque la couverture change", () => {
    expect(paths["/commandes/{id}/analyze-stock"].post.description).toContain("supply_plan_hash");
    expect(paths["/commandes/{id}/generate-affaires"].post.responses["409"]).toMatchObject({
      description: expect.stringContaining("COMMANDE_SUPPLY_PLAN_STALE"),
    });
  });
});
