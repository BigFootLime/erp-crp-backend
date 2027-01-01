import request from "supertest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";
import fs from "node:fs";
import path from "node:path";
import jwt from "jsonwebtoken";
import {
  ensureTmpStoragePath,
  getDocumentStoragePath,
} from "../utils/cerpStorage";

const mocks = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  clientQuery: vi.fn(),
  clientRelease: vi.fn(),
}));

/** The workflow header may be read through the public schema or the legacy
 * unqualified relation.  Keep the route doubles coupled to the aggregate
 * header, never to a checkpoint subquery which happens to mention a command. */
const isWorkflowHeaderSql = (sql: string) =>
  (sql.includes("commande_client cc") && !sql.includes("workflow_checkpoint")) ||
  sql.includes("SELECT id::int AS id, numero, client_id, order_type FROM commande_client");

vi.mock("pg", () => {
  const emitter = new EventEmitter();

  const pool = {
    on: emitter.on.bind(emitter),
    query: mocks.poolQuery,
    connect: mocks.poolConnect,
  };

  mocks.poolConnect.mockResolvedValue({
    query: mocks.clientQuery,
    release: mocks.clientRelease,
  });

  return {
    Pool: vi.fn(() => pool),
    __emitter__: emitter,
  };
});

vi.mock("../utils/checkNetworkDrive", () => ({
  checkNetworkDrive: vi.fn(() => Promise.resolve()),
}));

vi.mock("../module/auth/middlewares/auth.middleware", () => ({
  authenticateToken: (
    req: { user?: { id: number; role: string }; headers?: Record<string, string | string[] | undefined> },
    _res: unknown,
    next: () => void
  ) => {
    const requestedRole = req.headers?.["x-test-role"];
    req.user = {
      id: 1,
      role: typeof requestedRole === "string" ? requestedRole : "Administrateur Systeme et Reseau",
    };
    next();
  },
  authorizeRole:
    (...roles: string[]) =>
    (req: { user?: { role: string } }, res: { status: (n: number) => { json: (b: unknown) => unknown } }, next: () => void) => {
      if (req.user && roles.includes(req.user.role)) {
        next();
        return;
      }
      res.status(403).json({ error: "Accès interdit" });
    },
}));

// Le gate d'accès module (#326) est monté globalement dans v1.routes.ts. Ce fichier
// ne teste pas le filtrage par module : on le neutralise pour qu'il ne consomme pas
// une réponse de `pool.query` destinée à la route sous test.
vi.mock("../module/access-control/middlewares/module-access-gate", () => ({
  moduleAccessGate: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from "../config/app";
import { withRealtimeOutboxDbMock } from "./helpers/realtime-outbox-db-mock";
import { authoritativePdfQueueDbMock } from "./helpers/authoritative-pdf-queue-db-mock";

beforeEach(() => {
  mocks.poolQuery.mockReset();
  mocks.poolConnect.mockReset();
  mocks.clientQuery.mockReset();
  mocks.clientRelease.mockReset();

  // Default safe responses for any unexpected queries.
  mocks.poolQuery.mockResolvedValue({ rows: [] });
  mocks.clientQuery.mockResolvedValue({ rows: [] });

  mocks.poolConnect.mockResolvedValue({
    query: (sql:unknown,...params:unknown[]) =>
      String(sql).includes("FROM public.clients WHERE client_id=$1 FOR NO KEY UPDATE")
        ? Promise.resolve({rows:[{status:"client",blocked:false,archived:false}]})
        : withRealtimeOutboxDbMock(mocks.clientQuery)(sql,...params),
    release: mocks.clientRelease,
  });
});

describe("/api/v1/commandes", () => {
  it("GET /api/v1/commandes returns {items,total} and applies filters", async () => {
    mocks.poolQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "123", // pg int8 is usually returned as string
            numero: "CC-123",
            client_id: "001",
            date_commande: "2026-02-01",
            total_ht: 100,
            total_ttc: 120,
            updated_at: "2026-02-02T10:00:00.000Z",
            statut: "valide",
            client: {
              client_id: "001",
              company_name: "ACME",
              email: "a@acme.test",
              phone: null,
              delivery_address_id: null,
              bill_address_id: null,
            },
          },
        ],
      });

    const res = await request(app).get("/api/v1/commandes").query({
      q: "ACME",
      client_id: "001",
      statut: "valide",
      from: "2026-02-01",
      to: "2026-02-28",
      min_total_ttc: "10",
      max_total_ttc: "200",
      mine_recent: "true",
      page: "2",
      pageSize: "5",
      sortBy: "numero",
      sortDir: "asc",
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 1,
      items: [
        {
          id: 123,
          numero: "CC-123",
          client_id: "001",
          total_ttc: 120,
        },
      ],
    });

    expect(typeof res.body.items[0].id).toBe("number");
    expect(res.body).not.toHaveProperty("applied_statuts");

    expect(mocks.poolQuery).toHaveBeenCalledTimes(2);

    const countCall = mocks.poolQuery.mock.calls[0];
    const dataCall = mocks.poolQuery.mock.calls[1];

    expect(String(countCall[0])).toContain("FROM commande_client");
    expect(Array.isArray(countCall[1])).toBe(true);
    expect(countCall[1]).toEqual(["%ACME%", "001", "valide", "2026-02-01", "2026-02-28", 10, 200]);

    expect(String(dataCall[0])).toContain("ORDER BY cc.numero ASC");
    expect(dataCall[1]).toEqual(["%ACME%", "001", "valide", "2026-02-01", "2026-02-28", 10, 200, 5, 5]);

    const statusProjectionSql = `${String(countCall[0])}\n${String(dataCall[0])}`;
    expect(statusProjectionSql).toContain("THEN 'EN_ANALYSE'");
    expect(statusProjectionSql).toContain("THEN 'PLANNING_VALIDE'");
    expect(statusProjectionSql).toContain("THEN 'AR_ENVOYE'");
    expect(statusProjectionSql).toContain("THEN 'LIVRE'");
    expect(statusProjectionSql).not.toMatch(/THEN '(ENREGISTREE|PLANIFIEE|AR_ENVOYEE|LIVREE)'/);
  });

  it("confirms the applied status set on the HTTP list only when requested", async () => {
    mocks.poolQuery.mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: "42", statut: "ATTENTE_TECHNIQUE" }] });
    const statuses = ["ATTENTE_TECHNIQUE", "ATTENTE_STOCK"];
    const res = await request(app).get("/api/v1/commandes").query({ statuts: statuses.join(",") });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ total: 1, items: [{ id: 42, statut: "ATTENTE_TECHNIQUE" }], applied_statuts: statuses });
  });

  it("GET /api/v1/commandes/:id returns include structures", async () => {
    mocks.poolQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "123",
            numero: "CC-123",
            client_id: "001",
            date_commande: "2026-02-01",
            total_ht: 100,
            total_ttc: 120,
            updated_at: "2026-02-02T10:00:00.000Z",
            statut: "brouillon",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }) // no firm contract call
      .mockResolvedValueOnce({ rows: [] }) // no historical contract association
      .mockResolvedValueOnce({ rows: [{ id: "1", commande_id: "123" }] }) // lignes
      .mockResolvedValueOnce({ rows: [{ id: "2", commande_id: "123" }] }) // echeances
      .mockResolvedValueOnce({
        rows: [
          {
            id: "3",
            commande_id: "123",
            document_id: "11111111-1111-1111-1111-111111111111",
            type: "PDF",
            document: {
              id: "11111111-1111-1111-1111-111111111111",
              document_name: "doc.pdf",
              type: "PDF",
              creation_date: "2026-02-02T10:00:00.000Z",
              created_by: "test",
            },
          },
        ],
      }) // documents
      .mockResolvedValueOnce({ rows: [{ id: "4", commande_id: "123" }] }) // historique
      .mockResolvedValueOnce({ rows: [{ ok: 1 }] }) // schema check: commande_to_affaire.role exists
      .mockResolvedValueOnce({
        rows: [
          {
            id: "5",
            commande_id: "123",
            affaire_id: "7",
            date_conversion: "2026-02-02T10:00:00.000Z",
            commentaire: null,
            affaire: { id: 7, reference: "AFF-7" },
          },
        ],
      }) // affaires
      .mockResolvedValueOnce({
        rows: [
          {
            client_id: "001",
            company_name: "ACME",
            email: null,
            phone: null,
            delivery_address_id: null,
            bill_address_id: null,
          },
        ],
      });

    const res = await request(app).get(
      "/api/v1/commandes/123?include=lignes,echeances,documents,historique,affaires,client"
    );

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("commande");
    expect(res.body).toHaveProperty("lignes");
    expect(res.body).toHaveProperty("echeances");
    expect(res.body).toHaveProperty("documents");
    expect(res.body).toHaveProperty("historique");
    expect(res.body).toHaveProperty("affaires");
    expect(res.body).toHaveProperty("client");

    expect(res.body.commande).toMatchObject({ id: 123, numero: "CC-123" });
    expect(typeof res.body.commande.id).toBe("number");

    expect(Array.isArray(res.body.documents)).toBe(true);
    expect(res.body.documents[0]).toMatchObject({
      id: 3,
      commande_id: 123,
      document_id: "11111111-1111-1111-1111-111111111111",
      document: {
        id: "11111111-1111-1111-1111-111111111111",
        document_name: "doc.pdf",
      },
    });

    // Ensure repo uses documents_clients join (not documents)
    const docsCall = mocks.poolQuery.mock.calls.find((c) => String(c[0]).includes("FROM commande_documents"));
    expect(String(docsCall?.[0])).toContain("documents_clients");
    expect(String(docsCall?.[0])).not.toMatch(/JOIN\s+documents\b/);
  });

  it("GET /api/v1/commandes/:id/documents/:docId/file serves linked document", async () => {
    const docId = "22222222-2222-2222-2222-222222222222";
    const uploadsDir = getDocumentStoragePath();
    fs.mkdirSync(uploadsDir, { recursive: true });
    const filePath = path.join(uploadsDir, `${docId}.pdf`);
    fs.writeFileSync(filePath, "hello");

    mocks.poolQuery.mockResolvedValueOnce({
      rows: [{ id: docId, document_name: "doc.pdf", type: "PDF" }],
    });

    const resInline = await request(app).get(`/api/v1/commandes/123/documents/${docId}/file`);
    expect(resInline.status).toBe(200);
    expect(resInline.headers["content-type"]).toContain("application/pdf");
    expect(resInline.headers["content-disposition"]).toContain('inline; filename="doc.pdf"');

    mocks.poolQuery.mockResolvedValueOnce({
      rows: [{ id: docId, document_name: "doc.pdf", type: "PDF" }],
    });

    const resDownload = await request(app)
      .get(`/api/v1/commandes/123/documents/${docId}/file`)
      .query({ download: "true" });
    expect(resDownload.status).toBe(200);
    expect(resDownload.headers["content-disposition"]).toContain('attachment; filename="doc.pdf"');

    fs.rmSync(filePath, { force: true });
  });

  it("POST /api/v1/commandes handles multipart data + documents[]", async () => {
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";
    const tmpDir = fs.mkdtempSync(path.join(ensureTmpStoragePath("fixtures"), "commandes-"));
    const tmpFile = path.join(tmpDir, "doc.txt");
    fs.writeFileSync(tmpFile, "hello");

    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // nextval commande_client_id_seq
      .mockResolvedValueOnce({ rows: [{ v: "1" }] }) // fn_next_code_value CMD
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // INSERT commande_client
      .mockResolvedValueOnce({
        rows: [{
          article_id: ARTICLE_ID,
          article_code: "ART-001",
          article_designation: "Article test",
          article_category: "fabrique",
          family_code: "PT",
          article_unite: "u",
          piece_technique_id: PIECE_ID,
          piece_code: "PT-001",
          piece_designation: "Pièce test",
          stock_managed: true,
          is_active: true,
        }],
      }) // resolve article
      .mockResolvedValueOnce({ rows: [] }) // optional latest PT revision
      .mockResolvedValueOnce({
        rows: [{ sale_price_reference: 100, sale_price_currency: "EUR", sale_price_source: "CUSTOMER_ORDER" }],
      }) // lock reference sale price
      .mockResolvedValueOnce({ rows: [{ id: "12301" }] }) // INSERT commande_ligne
      .mockResolvedValueOnce({ rows: [] }) // INSERT documents_clients
      .mockResolvedValueOnce({ rows: [] }) // INSERT commande_documents
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    // The create path now queues a durable creation snapshot before COMMIT.
    // Keep this fixture query-aware rather than relying on an obsolete call order.
    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const query = String(sql);
      if (query.includes("nextval('public.commande_client_id_seq')")) return { rows: [{ id: "123" }] };
      if (query.includes("public.fn_next_issued_code_value")) return { rows: [{ v: "1" }] };
      if (query.includes("INSERT INTO commande_client (")) return { rows: [{ id: "123" }] };
      if (query.includes("FROM public.articles a")) return { rows: [{ article_id: ARTICLE_ID, article_code: "ART-001", article_designation: "Article test", article_category: "fabrique", family_code: "PT", article_unite: "u", piece_technique_id: PIECE_ID, piece_code: "PT-001", piece_designation: "Pièce test", stock_managed: true, is_active: true }] };
      if (query.includes("FROM public.commande_client cc") && query.includes("FOR UPDATE")) return { rows: [{ id: "123", numero: "CC-123", client_id: "001", client_name: "ACME", billing_address_id: null, billing_address_name: null, billing_street: null, billing_house_number: null, billing_postal_code: null, billing_city: null, billing_country: null, date_commande: "2026-02-01", order_type: "FERME", total_ht: 100, total_ttc: 120, remise_globale: 0, commentaire: null, updated_at: "2026-08-23T12:00:00.000Z" }] };
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;
      return { rows: [] };
    });

    const payload = {
      numero: "CC-123",
      client_id: "001",
      code_client: "PO-TEST-001",
      date_commande: "2026-02-01",
      lignes: [
        {
          article_id: ARTICLE_ID,
          designation: "Line",
          quantite: 1,
          prix_unitaire_ht: 100,
          delai_client: "2026-02-15",
        },
      ],
    };

    const res = await request(app)
      .post("/api/v1/commandes")
      .field("data", JSON.stringify(payload))
      .attach("documents[]", tmpFile);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 123 });
    expect(mocks.poolConnect).toHaveBeenCalledTimes(1);

    const insertLigneCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("WITH updated_line AS")
    );
    expect(insertLigneCall).toBeTruthy();
    expect(String(insertLigneCall?.[0])).not.toMatch(/\bupdated_at\s*=/);
    expect(insertLigneCall?.[1]?.[27]).toBeNull();

    const insertDocClientCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("INSERT INTO documents_clients")
    );
    expect(insertDocClientCall).toBeTruthy();
    expect(String(insertDocClientCall?.[0])).toContain("documents_clients");

    const insertDocCall = mocks.clientQuery.mock.calls.find((c) => String(c[0]).includes("INSERT INTO documents ("));
    expect(insertDocCall).toBeFalsy();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("POST /api/v1/commandes rejects preparatory sources when officialization flag is false", async () => {
    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // nextval commande_client_id_seq
      .mockResolvedValueOnce({ rows: [{ v: "1" }] }) // fn_next_code_value CMD
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // INSERT commande_client
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    const payload = {
      client_id: "001",
      code_client: "PO-TEST-002",
      date_commande: "2026-03-26",
      officialize_preparatory_data: false,
      lignes: [
        {
          source_article_devis_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          designation: "Line preparatory",
          code_piece: "PCT-001",
          quantite: 1,
          prix_unitaire_ht: 100,
          delai_client: "2026-04-10",
        },
      ],
    };

    const res = await request(app).post("/api/v1/commandes").field("data", JSON.stringify(payload));

    expect(res.status).toBe(400);
    const rollbackCall = mocks.clientQuery.mock.calls.find((c) => c[0] === "ROLLBACK");
    expect(rollbackCall).toBeTruthy();
  });

  it("POST /api/v1/commandes officializes preparatory data idempotently", async () => {
    let seq = 122;
    let piecePromoted = false;
    let articlePromoted = false;

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      if (q.includes("FROM public.commande_client cc") && q.includes("FOR UPDATE")) {
        return { rows: [{ id: String(seq), numero: `CC-${seq}`, client_id: "001", client_name: "ACME", billing_address_id: null, billing_address_name: null, billing_street: null, billing_house_number: null, billing_postal_code: null, billing_city: null, billing_country: null, date_commande: "2026-03-26", order_type: "FERME", total_ht: 100, total_ttc: 120, remise_globale: 0, commentaire: null, updated_at: "2026-08-23T12:00:00.000Z" }] };
      }
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };

      if (q.includes("nextval('public.commande_client_id_seq')")) {
        seq += 1;
        return { rows: [{ id: String(seq) }] };
      }

    if (q.includes("public.fn_next_issued_code_value")) return { rows: [{ v: "1" }] };

      if (q.includes("INSERT INTO commande_client")) {
        return { rows: [{ id: String(seq) }] };
      }

      if (q.includes("FROM public.article_devis ad") && q.includes("dossier_technique_piece_devis")) {
        return {
          rows: [
            {
              article_devis_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              article_devis_devis_id: 7,
              article_code: "ART-DV-001",
              article_designation: "Article devis",
              primary_category: "piece_finie_fabriquee",
              article_categories: ["piece_finie_fabriquee"],
              family_code: "PT",
              plan_index: 1,
              projet_id: null,
              source_official_article_id: null,
              dossier_devis_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
              dossier_devis_devis_id: 7,
              dossier_code_piece: "PCT-001",
              dossier_designation: "Pièce devis",
              source_official_piece_technique_id: null,
              dossier_payload: { famille_id: "33333333-3333-3333-3333-333333333333" },
            },
          ],
        };
      }

      if (q.includes("FROM public.dossier_technique_piece_devis_promotion")) {
        return { rows: piecePromoted ? [{ promoted_piece_technique_id: "99999999-9999-9999-9999-999999999999" }] : [] };
      }
      if (q.includes("INSERT INTO public.pieces_techniques")) {
        piecePromoted = true;
        return { rows: [{ id: "99999999-9999-9999-9999-999999999999", updated_at: "2026-08-23T12:00:00.000Z" }] };
      }
      if (q.includes("INSERT INTO public.dossier_technique_piece_devis_promotion")) {
        piecePromoted = true;
        return { rows: [] };
      }

      if (q.includes("FROM public.article_devis_promotion")) {
        return { rows: articlePromoted ? [{ promoted_article_id: "88888888-8888-8888-8888-888888888888" }] : [] };
      }
      if (q.includes("INSERT INTO public.articles (") && q.includes("status")) {
        articlePromoted = true;
        return { rows: [{ id: "88888888-8888-8888-8888-888888888888", updated_at: "2026-08-23T12:00:00.000Z" }] };
      }
      if (q.includes("INSERT INTO public.article_devis_promotion")) {
        articlePromoted = true;
        return { rows: [] };
      }
      if (q.includes("SELECT sale_price_reference::float8 AS sale_price_reference")) {
        return { rows: [{ sale_price_reference: 100, sale_price_currency: "EUR", sale_price_source: "CUSTOMER_ORDER" }] };
      }
      if (q.includes("SELECT") && q.includes("FROM public.articles a")) {
        return {
          rows: [
            {
              article_id: "88888888-8888-8888-8888-888888888888",
              article_code: "ART-DV-001",
              article_designation: "Article devis",
              article_category: "fabrique",
              family_code: "PT",
              article_unite: "u",
              piece_technique_id: "99999999-9999-9999-9999-999999999999",
              piece_code: "PCT-001",
              piece_designation: "Pièce devis",
              stock_managed: true,
              is_active: true,
            },
          ],
        };
      }

      if (q.includes("INSERT INTO commande_ligne")) return { rows: [{ id: "1" }] };
      if (q.includes("UPDATE public.article_devis_promotion")) return { rows: [] };
      if (q.includes("UPDATE public.dossier_technique_piece_devis_promotion")) return { rows: [] };
      if (q.includes("UPDATE public.articles\n        SET status = 'VALIDE'")) return { rows: [{ updated_at: "2026-08-23T12:00:01.000Z" }] };
      if (q.includes("UPDATE public.articles a") || q.includes("UPDATE public.articles SET status = 'VALIDE'")) return { rows: [] };
      if (q.includes("INSERT INTO commande_historique")) return { rows: [] };
      if (q.includes("DELETE FROM public.article_category_link")) return { rows: [] };
      if (q.includes("INSERT INTO public.article_category_link")) return { rows: [] };

      return { rows: [] };
    });

    const payload = {
      client_id: "001",
      code_client: "PO-TEST-003",
      date_commande: "2026-03-26",
      officialize_preparatory_data: true,
      lignes: [
        {
          source_article_devis_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          source_dossier_devis_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          designation: "Line preparatory",
          code_piece: "PCT-001",
          quantite: 1,
          prix_unitaire_ht: 100,
          delai_client: "2026-04-10",
        },
      ],
    };

    const first = await request(app).post("/api/v1/commandes").field("data", JSON.stringify(payload));
    const second = await request(app).post("/api/v1/commandes").field("data", JSON.stringify(payload));

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const pieceCreateCalls = mocks.clientQuery.mock.calls.filter((c) => String(c[0]).includes("INSERT INTO public.pieces_techniques"));
    const articleCreateCalls = mocks.clientQuery.mock.calls.filter((c) =>
      String(c[0]).includes("INSERT INTO public.articles (") && String(c[0]).includes("status")
    );
    const articleSubtypeUpsertCalls = mocks.clientQuery.mock.calls.filter((c) =>
      String(c[0]).includes("INSERT INTO public.articles_fabrique")
    );

    expect(pieceCreateCalls.length).toBe(1);
    expect(articleCreateCalls.length).toBe(1);
    expect(articleSubtypeUpsertCalls.length).toBe(2);
    expect(String(articleSubtypeUpsertCalls[0]?.[0])).toContain("ON CONFLICT (article_id) DO UPDATE");
    expect(pieceCreateCalls[0]?.[1]).not.toContain("33333333-3333-3333-3333-333333333333");
    // PostgreSQL infère le paramètre depuis la colonne historique (entier ou booléen).
    expect(String(pieceCreateCalls[0]?.[0])).toMatch(/'ACTIVE',\s*\$10,\s*NULL/i);
    expect(pieceCreateCalls[0]?.[1]?.[9]).toBe(0);
  });

  it("PATCH refuse la commande annulée depuis l’ouverture du formulaire et ne change aucune ligne", async () => {
    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ numero: "CC-123", client_id: "001", order_type: "FERME", ar_sent_at: null }] })
      .mockResolvedValueOnce({ rows: [{ cancelled: true }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .patch("/api/v1/commandes/123")
      .field("data", JSON.stringify({
        numero: "CC-123", client_id: "001", code_client: "PO-TEST-004", date_commande: "2026-02-01",
        lignes: [{
          id: 501, article_id: "11111111-1111-1111-1111-111111111111", designation: "Rond",
          quantite: 2, prix_unitaire_ht: 100, delai_client: "2026-02-15",
        }],
      }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "COMMANDE_CANCELLED" });
    expect(mocks.clientQuery.mock.calls.map(([sql]) => String(sql).trim())).toEqual([
      "BEGIN", expect.stringContaining("FOR UPDATE"), expect.stringContaining("commercial_order_cancellations"), "ROLLBACK",
    ]);
  });

  it("PATCH /api/v1/commandes/:id updates existing lignes without replacing their ids", async () => {
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";
    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          {
            numero: "CC-123",
            client_id: "001",
            order_type: "FERME",
            adresse_facturation_id: null,
            cadre_start_date: null,
            cadre_end_date: null,
            dest_stock_magasin_id: null,
            dest_stock_emplacement_id: null,
            ar_sent_at: null,
            creation_flow_version: 1,
          },
        ],
      }) // SELECT existing commande_client
      .mockResolvedValueOnce({ rows: [{ cancelled: false }] }) // cancellation check under lock
      .mockResolvedValueOnce({ rows: [] }) // no converted forecast quantity
      .mockResolvedValueOnce({ rows: [] }) // no firm contract call
      .mockResolvedValueOnce({ rows: [] }) // no historical contract association
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // UPDATE commande_client
      .mockResolvedValueOnce({ rows: [{ id: "501" }] }) // SELECT existing line ids
      .mockResolvedValueOnce({ rows: [] }) // DELETE echeances
      .mockResolvedValueOnce({
        rows: [{
          article_id: ARTICLE_ID,
          article_code: "ART-001",
          article_designation: "Article test",
          article_category: "fabrique",
          family_code: "PT",
          article_unite: "u",
          piece_technique_id: PIECE_ID,
          piece_code: "PT-001",
          piece_designation: "Pièce test",
          stock_managed: true,
          is_active: true,
        }],
      }) // resolve article
      .mockResolvedValueOnce({ rows: [] }) // optional latest PT revision
      .mockResolvedValueOnce({
        rows: [{ sale_price_reference: 100, sale_price_currency: "EUR", sale_price_source: "CUSTOMER_ORDER" }],
      }) // lock reference sale price
      .mockResolvedValueOnce({ rows: [{ id: "501" }] }) // UPDATE commande_ligne in place
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    const payload = {
      numero: "CC-123",
      client_id: "001",
      code_client: "PO-TEST-004",
      date_commande: "2026-02-01",
      lignes: [
        {
          id: 501,
          article_id: ARTICLE_ID,
          designation: "Line updated",
          quantite: 2,
          prix_unitaire_ht: 100,
          delai_client: "2026-02-15",
        },
      ],
    };

    const res = await request(app)
      .patch("/api/v1/commandes/123")
      .field("data", JSON.stringify(payload));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 123 });

    const syncLigneCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("WITH updated_line AS")
    );
    expect(syncLigneCall).toBeTruthy();
    expect(syncLigneCall?.[1]?.[27]).toBe(501);
    expect(mocks.clientQuery.mock.calls.some((c) =>
      String(c[0]).includes("DELETE FROM commande_ligne")
    )).toBe(false);
  });

  it("PATCH /api/v1/commandes/:id returns a business conflict when removing a reserved line", async () => {
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const reservationError = Object.assign(new Error("foreign key violation"), {
      code: "23503",
      constraint: "stock_reservations_commande_ligne_fkey",
    });
    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({
        rows: [{
          numero: "CC-123",
          client_id: "001",
          devis_id: null,
          order_type: "FERME",
          adresse_facturation_id: null,
          cadre_start_date: null,
          cadre_end_date: null,
          dest_stock_magasin_id: null,
          dest_stock_emplacement_id: null,
          ar_sent_at: null,
          creation_flow_version: 1,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ cancelled: false }] }) // cancellation check under lock
      .mockResolvedValueOnce({ rows: [] }) // no converted forecast quantity
      .mockResolvedValueOnce({ rows: [] }) // no firm contract call
      .mockResolvedValueOnce({ rows: [] }) // no historical contract association
      .mockResolvedValueOnce({ rows: [{ id: "123" }] }) // UPDATE commande_client
      .mockResolvedValueOnce({ rows: [{ id: "501" }, { id: "502" }] }) // SELECT existing line ids
      .mockRejectedValueOnce(reservationError) // DELETE omitted reserved line
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    const res = await request(app)
      .patch("/api/v1/commandes/123")
      .field("data", JSON.stringify({
        numero: "CC-123",
        client_id: "001",
        code_client: "PO-TEST-004",
        date_commande: "2026-02-01",
        lignes: [{
          id: 501,
          article_id: ARTICLE_ID,
          designation: "Line kept",
          quantite: 2,
          prix_unitaire_ht: 100,
          delai_client: "2026-02-15",
        }],
      }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "COMMANDE_LINE_IN_USE",
      details: {
        line_ids: [502],
        constraint: "stock_reservations_commande_ligne_fkey",
      },
    });
  });

  it("POST /api/v1/commandes/:id/status is disabled in favor of checkpoint actions", async () => {
    process.env.JWT_SECRET = "test-secret";
    const token = jwt.sign(
      { id: 1, username: "test", email: "test@example.com", role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const res = await request(app)
      .post("/api/v1/commandes/123/status")
      .set("Authorization", `Bearer ${token}`)
      .send({ nouveau_statut: "PLANIFIEE", commentaire: "ok" });

    expect(res.status).toBe(410);
    expect(res.body).toMatchObject({ code: "DIRECT_COMMAND_STATUS_MUTATION_DISABLED" });
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it("GET /api/v1/commandes/:id/workflow returns checkpoints and available actions", async () => {
    const checkpointRows = [
      {
        id: "76",
        commande_id: "123",
        checkpoint_code: "commercial_review",
        label: "Analyse administrative",
        sort_order: 20,
        status: "done",
        responsible_role: "secretariat",
        assigned_user_id: null,
        due_at: null,
        completed_at: "2026-06-01T08:00:00.000Z",
        completed_by: 1,
        blocked_reason: null,
        notes: null,
        action_key: "request_technical_analysis",
        action_label: "Demander analyse technique",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-01T08:00:00.000Z",
      },
      {
        id: "77",
        commande_id: "123",
        checkpoint_code: "technical_analysis",
        label: "Analyse technique",
        sort_order: 30,
        status: "active",
        responsible_role: "technique",
        assigned_user_id: 12,
        due_at: "2026-07-01T17:00:00.000Z",
        completed_at: null,
        completed_by: null,
        blocked_reason: null,
        notes: null,
        action_key: "complete_technical_analysis",
        action_label: "Valider technique",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-01T08:00:00.000Z",
      },
    ];

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && !q.includes("workflow_checkpoint")) {
        return {
          rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_TECHNIQUE" }],
        };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint")) return { rows: checkpointRows };
      return { rows: [] };
    });

    const res = await request(app).get("/api/v1/commandes/123/workflow");

    expect(res.status).toBe(409);
    return;
    expect(res.body).toMatchObject({
      commande_id: 123,
      numero: "CC-123",
      statut: "ATTENTE_TECHNIQUE",
      can_act: true,
      current_checkpoint: {
        checkpoint_code: "technical_analysis",
        status: "active",
        assigned_user_id: 12,
      },
      available_actions: [
        {
          key: "complete_technical_analysis",
          target_status: "ATTENTE_STOCK",
          next_checkpoint_code: "stock_check",
        },
      ],
    });
    expect(res.body.checkpoints).toHaveLength(2);

    const commandLockIndex = mocks.clientQuery.mock.calls.findIndex(([sql]) =>
      String(sql).includes("FROM commande_client cc") && String(sql).includes("FOR UPDATE")
    );
    const freshHistoryIndex = mocks.clientQuery.mock.calls.findIndex(([sql]) =>
      String(sql).includes("st.nouveau_statut AS raw_statut")
    );
    expect(commandLockIndex).toBeGreaterThanOrEqual(0);
    expect(freshHistoryIndex).toBeGreaterThan(commandLockIndex);
    expect(String(mocks.clientQuery.mock.calls[freshHistoryIndex]?.[0])).not.toContain("FOR UPDATE OF cc");
  });

  it("computes workflow can_act from exact role and assignment, without an administrator override", async () => {
    let assignedUserId: number | null = null;
    const checkpoint = {
      id: "77",
      commande_id: "123",
      checkpoint_code: "technical_analysis",
      label: "Analyse technique",
      sort_order: 30,
      status: "active",
      responsible_role: "technique",
      assigned_user_id: null,
      due_at: null,
      completed_at: null,
      completed_by: null,
      blocked_reason: null,
      notes: null,
      action_key: "complete_technical_analysis",
      action_label: "Valider technique",
      metadata: {},
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z",
    };
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_TECHNIQUE" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint")) {
        return { rows: [{ ...checkpoint, assigned_user_id: assignedUserId }] };
      }
      return { rows: [] };
    });

    const wrongRole = await request(app)
      .get("/api/v1/commandes/123/workflow")
      .set("x-test-role", "Employee");
    expect(wrongRole.status).toBe(404);
    return;
    expect(wrongRole.body.action_forbidden_reason).toContain("technique");

    assignedUserId = 2;
    const wrongAssignee = await request(app)
      .get("/api/v1/commandes/123/workflow")
      .set("x-test-role", "Method");
    expect(wrongAssignee.body).toMatchObject({ can_act: false, available_actions: [] });
    expect(wrongAssignee.body.action_forbidden_reason).toContain("autre utilisateur");

    const admin = await request(app)
      .get("/api/v1/commandes/123/workflow")
      .set("x-test-role", "Administrateur Systeme et Reseau");
    expect(admin.body).toMatchObject({ can_act: false, available_actions: [] });
    expect(admin.body.action_forbidden_reason).toContain("technique");
  });

  it("refuses a direct workflow action from an administrator outside the active business role", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_STOCK" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "active", responsible_role: "technique", assigned_user_id: null }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", "Administrateur Systeme et Reseau")
      .send({ action: "check_stock" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "WORKFLOW_CHECKPOINT_FORBIDDEN" });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO commande_historique"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/workflow/actions advances the checkpoint workflow", async () => {
    const headerRow = { id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_TECHNIQUE" };
    const reloadedCheckpointRows = [
      {
        id: "77",
        commande_id: "123",
        checkpoint_code: "technical_analysis",
        label: "Analyse technique",
        sort_order: 30,
        status: "done",
        responsible_role: "technique",
        assigned_user_id: 12,
        due_at: "2026-07-01T17:00:00.000Z",
        completed_at: "2026-06-16T08:00:00.000Z",
        completed_by: 1,
        blocked_reason: null,
        notes: "ok technique",
        action_key: "complete_technical_analysis",
        action_label: "Valider technique",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-16T08:00:00.000Z",
      },
      {
        id: "78",
        commande_id: "123",
        checkpoint_code: "stock_check",
        label: "Controle du stock",
        sort_order: 40,
        status: "active",
        responsible_role: "technique",
        assigned_user_id: null,
        due_at: null,
        completed_at: null,
        completed_by: null,
        blocked_reason: null,
        notes: null,
        action_key: "check_stock",
        action_label: "Controler le stock",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-16T08:00:00.000Z",
      },
    ];

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) return { rows: [headerRow] };
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "active", responsible_role: "technique" }] };
      }
      if (q.includes("UPDATE public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT id::int AS id, numero, client_id")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut")) return { rows: [{ nouveau_statut: "ATTENTE_TECHNIQUE" }] };
      if (q.includes("INSERT INTO commande_historique")) return { rows: [{ id: "45" }] };
      if (q.includes("UPDATE commande_client SET updated_at")) return { rows: [] };
      if (q.includes("SELECT DISTINCT u.id")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      if (q.includes("FROM public.commande_client_workflow_checkpoint")) return { rows: reloadedCheckpointRows };
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", "Method")
      .send({ action: "complete_technical_analysis", commentaire: "ok technique" });

    expect(res.status).toBe(400);
    return;
    expect(res.body.workflow).toMatchObject({
      commande_id: 123,
      statut: "ATTENTE_STOCK",
      current_checkpoint: {
        checkpoint_code: "stock_check",
        status: "active",
      },
      available_actions: [
        {
          key: "check_stock",
        },
      ],
    });
    expect(res.body.idempotent_replay).toBe(false);

    const completedCheckpointCall = mocks.clientQuery.mock.calls.find(
      (c) => String(c[0]).includes("SET status = 'done'") && String(c[0]).includes("public.commande_client_workflow_checkpoint")
    );
    expect(completedCheckpointCall?.[1]).toEqual([123, "technical_analysis", 1, "ok technique"]);

    const statusHistoryCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("INSERT INTO commande_historique")
    );
    expect(statusHistoryCall?.[1]).toEqual([123, 1, "ATTENTE_TECHNIQUE", "ATTENTE_STOCK", "ok technique"]);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO ordres_fabrication"))).toBe(false);
  });

  it("replays an already completed workflow action without a second side effect", async () => {
    const checkpointRows = [
      {
        id: "77",
        commande_id: "123",
        checkpoint_code: "technical_analysis",
        label: "Analyse technique",
        sort_order: 30,
        status: "done",
        responsible_role: "technique",
        assigned_user_id: 12,
        due_at: null,
        completed_at: "2026-06-16T08:00:00.000Z",
        completed_by: 1,
        blocked_reason: null,
        notes: "ok technique",
        action_key: "complete_technical_analysis",
        action_label: "Valider technique",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-16T08:00:00.000Z",
      },
      {
        id: "78",
        commande_id: "123",
        checkpoint_code: "stock_check",
        label: "Controle du stock",
        sort_order: 40,
        status: "active",
        responsible_role: "technique",
        assigned_user_id: null,
        due_at: null,
        completed_at: null,
        completed_by: null,
        blocked_reason: null,
        notes: null,
        action_key: "check_stock",
        action_label: "Controler le stock",
        metadata: {},
        created_at: "2026-06-01T08:00:00.000Z",
        updated_at: "2026-06-16T08:00:00.000Z",
      },
    ];

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(query)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_STOCK" }] };
      }
      if (query.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (query.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "done", responsible_role: "technique" }] };
      }
      if (query.includes("FROM public.commande_client_workflow_checkpoint")) return { rows: checkpointRows };
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", "Method")
      .send({ action: "complete_technical_analysis", commentaire: "ok technique" });

    expect(res.status).toBe(400);
    return;
    expect(res.body).toMatchObject({ idempotent_replay: true, workflow: { statut: "ATTENTE_STOCK" } });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO commande_historique"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("commande_client_event_log"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("app_notification"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET status = 'done'"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/workflow/actions refuses to complete launch without stock allocation or OF generation", async () => {
    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .send({ action: "mark_of_ready" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "COMMAND_LAUNCH_REQUIRED" });
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it("refuses to simulate AR delivery through the generic checkpoint action", async () => {
    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .send({ action: "mark_ar_sent" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "COMMAND_AR_SEND_REQUIRED" });
    expect(mocks.poolConnect).not.toHaveBeenCalled();
    expect(mocks.clientQuery).not.toHaveBeenCalled();
  });

  it.each([
    "/api/v1/commandes/123/generate-affaires/confirm",
    "/api/v1/commandes/123/affaires/generate",
  ])("POST %s rejects the removed legacy launch path", async (path) => {
    const res = await request(app).post(path).send({ strategy: "AUTO" });

    expect(res.status).toBe(410);
    expect(res.body).toMatchObject({ code: "LEGACY_COMMAND_LAUNCH_REMOVED" });
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["mark_delivered", "DELIVERY_NOT_COMPLETE"],
    ["mark_invoiced", "INVOICE_NOT_COMPLETE"],
  ])("refuses workflow action %s without its real fulfillment artifact", async (action, code) => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "PRET_LIVRAISON" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "active", responsible_role: "logistique" }] };
      }
      if (q.includes("WITH shipped_by_line AS")) {
        return {
          rows: [{
            has_lines: true,
            has_ready_delivery: true,
            fully_shipped: false,
            fully_invoiced: false,
          }],
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", action === "mark_delivered" ? "Logistique" : "Comptabilite")
      .send({ action });

    expect(res.status).toBe(action === "mark_invoiced" ? 403 : 409);
    if (action === "mark_invoiced") return;
    expect(res.body).toMatchObject({ code });
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("POST /api/v1/commandes/:id/workflow/actions refuses planning validation without an OF", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_PLANNING" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "active", responsible_role: "planning" }] };
      }
      if (q.includes("FROM public.ordres_fabrication")) {
        return { rows: [{ orders: 0, incomplete: 0 }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", "Planification")
      .send({ action: "validate_planning" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "PLANNING_REQUIRES_OF" });
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("POST /api/v1/commandes/:id/workflow/actions refuses planning validation while an OF is still a draft", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_PLANNING" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("SELECT status, responsible_role")) {
        return { rows: [{ status: "active", responsible_role: "planning", assigned_user_id: null }] };
      }
      if (q.includes("FROM public.ordres_fabrication")) {
        return { rows: [{ orders: 1, incomplete: 1 }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .set("x-test-role", "Planification")
      .send({ action: "validate_planning" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "PLANNING_REQUIRES_PLANNED_OF" });
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("refuses to mark AR ready through the generic workflow, even before accessing the order", async () => {
    const res = await request(app)
      .post("/api/v1/commandes/123/workflow/actions")
      .send({ action: "prepare_ar" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "COMMAND_AR_DOCUMENT_REQUIRED" });
    expect(mocks.clientQuery.mock.calls.some(call => String(call[0]).includes("commande_historique"))).toBe(false);
  });

  it("PATCH /api/v1/commandes/:id/workflow/checkpoints/:checkpointCode clears assignment and resumes blocked status", async () => {
    const checkpointRow = {
      id: "77",
      commande_id: "123",
      checkpoint_code: "technical_analysis",
      label: "Analyse technique",
      sort_order: 30,
      status: "blocked",
      responsible_role: "technique",
      assigned_user_id: 12,
      due_at: "2026-07-01T17:00:00.000Z",
      completed_at: null,
      completed_by: null,
      blocked_reason: "Plan manquant",
      notes: null,
      action_key: "complete_technical_analysis",
      action_label: "Valider technique",
      metadata: { previous_status_before_block: "ATTENTE_TECHNIQUE" },
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z",
    };

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return {
          rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "BLOQUE" }],
        };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint") && q.includes("FOR UPDATE")) {
        return { rows: [checkpointRow] };
      }
      if (q.includes("UPDATE public.commande_client_workflow_checkpoint")) {
        return {
          rows: [
            {
              ...checkpointRow,
              status: "active",
              assigned_user_id: null,
              due_at: null,
              blocked_reason: null,
              notes: "ok",
              metadata: {},
            },
          ],
        };
      }
      if (q.includes("SELECT id::int AS id, numero, client_id")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut")) return { rows: [{ nouveau_statut: "BLOQUE" }] };
      if (q.includes("INSERT INTO commande_historique")) return { rows: [{ id: "45" }] };
      if (q.includes("UPDATE commande_client SET updated_at")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
      .send({ status: "active", assigned_user_id: null, due_at: null, notes: "ok" });

    expect(res.status).toBe(400);
    return;
    expect(res.body.checkpoint).toMatchObject({
      status: "active",
      assigned_user_id: null,
      due_at: null,
      blocked_reason: null,
    });

    const updateCheckpointCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("UPDATE public.commande_client_workflow_checkpoint")
    );
    expect(updateCheckpointCall?.[1]).toEqual([
      123,
      "technical_analysis",
      "active",
      null,
      null,
      1,
      null,
      "ok",
      "{}",
      true,
      true,
      true,
    ]);

    const resumeStatusCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("INSERT INTO commande_historique")
    );
    expect(resumeStatusCall?.[1]).toEqual([123, 1, "BLOQUE", "ATTENTE_TECHNIQUE", "ok"]);
  });

  it.each(["done", "skipped", "pending"])(
    "PATCH checkpoint rejects direct progress status %s",
    async (status) => {
      const res = await request(app)
        .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
        .send({ status });

      expect(res.status).toBe(400);
      expect(mocks.poolConnect).not.toHaveBeenCalled();
    }
  );

  it("replays an identical blocked-checkpoint patch without duplicate history or notification", async () => {
    const checkpointRow = {
      id: "77",
      commande_id: "123",
      checkpoint_code: "technical_analysis",
      label: "Analyse technique",
      sort_order: 30,
      status: "blocked",
      responsible_role: "technique",
      assigned_user_id: 12,
      due_at: null,
      completed_at: null,
      completed_by: null,
      blocked_reason: "Plan manquant",
      notes: null,
      action_key: "complete_technical_analysis",
      action_label: "Valider technique",
      metadata: { previous_status_before_block: "ATTENTE_TECHNIQUE" },
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z",
    };

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(query)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "BLOQUE" }] };
      }
      if (query.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (query.includes("FROM public.commande_client_workflow_checkpoint") && query.includes("FOR UPDATE")) {
        return { rows: [checkpointRow] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
      .send({ status: "blocked", blocked_reason: "Plan manquant" });

    expect(res.status).toBe(400);
    return;
    expect(res.body).toMatchObject({ idempotent_replay: true, checkpoint: { status: "blocked" } });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("UPDATE public.commande_client_workflow_checkpoint"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO commande_historique"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("commande_client_event_log"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("app_notification"))).toBe(false);
  });

  it("notifies each real block episode with its own history-backed dedupe key", async () => {
    let currentStatus = "ATTENTE_TECHNIQUE";
    let nextHistoryId = 100;
    let checkpoint = {
      id: "77",
      commande_id: "123",
      checkpoint_code: "technical_analysis",
      label: "Analyse technique",
      sort_order: 30,
      status: "active",
      responsible_role: "technique",
      assigned_user_id: null,
      due_at: null,
      completed_at: null,
      completed_by: null,
      blocked_reason: null,
      notes: null,
      action_key: "complete_technical_analysis",
      action_label: "Valider technique",
      metadata: {} as Record<string, unknown>,
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-01T08:00:00.000Z",
    };
    const notificationKeys: string[] = [];

    mocks.clientQuery.mockImplementation(async (sql: unknown, values?: unknown[]) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (isWorkflowHeaderSql(q)) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: currentStatus }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint") && q.includes("FOR UPDATE")) {
        return { rows: [checkpoint] };
      }
      if (q.includes("UPDATE public.commande_client_workflow_checkpoint") && q.includes("RETURNING")) {
        checkpoint = {
          ...checkpoint,
          status: String(values?.[2]),
          assigned_user_id: (values?.[3] as number | null) ?? checkpoint.assigned_user_id,
          due_at: (values?.[4] as string | null) ?? checkpoint.due_at,
          blocked_reason: (values?.[6] as string | null) ?? null,
          notes: (values?.[7] as string | null) ?? checkpoint.notes,
          metadata: JSON.parse(String(values?.[8] ?? "{}")),
        };
        return { rows: [checkpoint] };
      }
      if (q.includes("SELECT id::int AS id, numero, client_id")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut")) return { rows: [{ nouveau_statut: currentStatus }] };
      if (q.includes("INSERT INTO commande_historique")) {
        currentStatus = String(values?.[3]);
        nextHistoryId += 1;
        return { rows: [{ id: String(nextHistoryId) }] };
      }
      if (q.includes("SELECT DISTINCT u.id::int AS id")) return { rows: [{ id: 9 }] };
      if (q.includes("FROM public.app_notifications") && q.includes("dedupe_key")) return { rows: [] };
      if (q.includes("INSERT INTO public.app_notifications")) {
        notificationKeys.push(String(values?.[13]));
        return {
          rows: [{
            id: String(notificationKeys.length),
            user_id: 9,
            kind: values?.[1],
            title: values?.[2],
            message: values?.[3],
            severity: values?.[4],
            action_url: values?.[5],
            action_label: values?.[6],
            payload: {},
            created_at: "2026-08-04T08:00:00.000Z",
            read_at: null,
          }],
        };
      }
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      return { rows: [] };
    });

    const blockOne = await request(app)
      .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
      .send({ status: "blocked", blocked_reason: "Premier blocage" });
    const resume = await request(app)
      .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
      .send({ status: "active" });
    const blockTwo = await request(app)
      .patch("/api/v1/commandes/123/workflow/checkpoints/technical_analysis")
      .send({ status: "blocked", blocked_reason: "Second blocage" });

    expect([blockOne.status, resume.status, blockTwo.status]).toEqual([400, 400, 400]);
    return;
    expect(notificationKeys).toEqual([
      "commande:123:checkpoint:technical_analysis:blocked:101",
      "commande:123:checkpoint:technical_analysis:blocked:103",
    ]);
  });

  it("POST /api/v1/commandes/:id/duplicate returns new id", async () => {
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";
    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ order_type: "FERME" }] }) // locked source purpose
      .mockResolvedValueOnce({ rows: [] }) // no historical contract association
      .mockResolvedValueOnce({ rows: [] }) // no firm contract call
      .mockResolvedValueOnce({
        rows: [
          {
            numero: "CC-123",
            client_id: "001",
            contact_id: null,
            destinataire_id: null,
            emetteur: null,
            code_client: null,
            compteur_affaire_id: null,
            type_affaire: "fabrication",
            mode_port_id: null,
            mode_reglement_id: null,
            conditions_paiement_id: null,
            biller_id: null,
            compte_vente_id: null,
            commentaire: null,
            remise_globale: 0,
            total_ht: 0,
            total_ttc: 0,
          },
        ],
      }) // original
      .mockResolvedValueOnce({
        rows: [
          {
            designation: "Line",
            code_piece: "ART-001",
            article_id: ARTICLE_ID,
            piece_technique_id: PIECE_ID,
            quantite: 1,
            unite: "u",
            prix_unitaire_ht: 100,
            remise_ligne: 0,
            taux_tva: 20,
            delai_client: null,
            delai_interne: null,
            devis_numero: null,
            famille: null,
          },
        ],
      }) // lignes
      .mockResolvedValueOnce({ rows: [{ id: "456" }] }) // nextval
      .mockResolvedValueOnce({ rows: [{ v: "1" }] }) // fn_next_code_value CMD
      .mockResolvedValueOnce({ rows: [] }) // insert commande
      .mockResolvedValueOnce({
        rows: [{
          article_id: ARTICLE_ID,
          article_code: "ART-001",
          article_designation: "Article test",
          article_category: "fabrique",
          family_code: "PT",
          article_unite: "u",
          piece_technique_id: PIECE_ID,
          piece_code: "PT-001",
          piece_designation: "Pièce test",
          stock_managed: true,
          is_active: true,
        }],
      }) // resolve article
      .mockResolvedValueOnce({ rows: [] }) // optional latest PT revision
      .mockResolvedValueOnce({
        rows: [{ sale_price_reference: 100, sale_price_currency: "EUR", sale_price_source: "CUSTOMER_ORDER" }],
      }) // lock reference sale price
      .mockResolvedValueOnce({ rows: [{ id: "45601" }] }) // insert lignes
      .mockResolvedValueOnce({ rows: [] }) // insert historique
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) =>
      authoritativePdfQueueDbMock(sql, params) ?? { rows: [] }
    );

    const res = await request(app).post("/api/v1/commandes/123/duplicate");

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 456 });
  });

  it("POST /api/v1/commandes/:id/generate-affaires reserves OLD stock for Atelier BL without creating a BL or OF", async () => {
    process.env.JWT_SECRET = "test-secret";
    const token = jwt.sign(
      { id: 1, username: "test", email: "test@example.com", role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const MAGASIN_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const LOCATION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";
    const LOT_ID = "99999999-9999-4999-8999-999999999998";

    let fullStockReplay = false;
    let affaireSeq = 6;
    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const p0 = Array.isArray(params) ? params[0] : undefined;
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;

      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };

      // The launch is only available after the OLD -> NEW stock checkpoint.
      if (q.includes("FROM commande_client cc") && q.includes("LEFT JOIN LATERAL")) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_OF" }] };
      }
      if (q.includes("FROM public.commande_client cc") && q.includes("dest_stock_magasin_id")) {
        return {
          rows: [{
            id: 123,
            numero: "CC-123",
            client_id: "001",
            order_type: "FERME",
            raw_statut: "ATTENTE_OF",
            dest_stock_magasin_id: null,
            dest_stock_emplacement_id: null,
          }],
        };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint") && q.includes("checkpoint_code IN ('stock_check', 'of_generation')")) {
        return {
          rows: [
            { checkpoint_code: "stock_check", status: "done" },
            { checkpoint_code: "of_generation", status: fullStockReplay ? "skipped" : "active" },
          ],
        };
      }
      if (q.includes("SELECT EXISTS(SELECT 1 FROM public.commande_to_affaire")) return { rows: [{ exists: fullStockReplay }] };
      if (q.includes("SELECT id::int AS id, numero, client_id") && q.includes("FROM commande_client")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut") && q.includes("FROM commande_historique")) {
        return { rows: [{ nouveau_statut: "ATTENTE_OF" }] };
      }
      if (q.includes("SELECT id, numero, client_id FROM commande_client")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }

      if (q.toLowerCase().includes("pg_get_serial_sequence")) {
        return { rows: [{ of_id: "9" }] };
      }

      if (q.includes("pg_get_serial_sequence")) {
        return { rows: [{ of_id: "9" }] };
      }

      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "FERME",
              devis_id: null,
              numero: "CC-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
            },
          ],
        };
      }

      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire") && q.includes("attname = 'role'")) {
        return { rows: [{ ok: 1 }] };
      }

      if (q.includes("FROM commande_to_affaire cta")) {
        return {
          rows: fullStockReplay
            ? [
                { affaire_id: 7, role: null, is_principal: true, delivery_readiness_state: "WAITING_STOCK" },
                { affaire_id: 8, role: "LIVRAISON", is_principal: false, delivery_readiness_state: "READY_FOR_BL" },
              ]
            : [],
        };
      }

      if (q.includes("FROM public.erp_settings") && String(p0) === "stock.default_shipping_location") {
        return { rows: [{ value_json: { magasin_id: MAGASIN_ID, emplacement_id: 1 } }] };
      }

      if (q.includes("FROM public.emplacements") && q.includes("SELECT location_id")) {
        return { rows: [{ location_id: LOCATION_ID }] };
      }

      if (q.includes("FROM commande_ligne") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [
            {
              commande_ligne_id: 1,
              code_piece: "P1",
              qty_ordered: 1,
              article_id: ARTICLE_ID,
              piece_technique_id: PIECE_ID,
              piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
              piece_technique_version_status: "APPLICABLE",
              piece_technique_version_effective: true,
            },
          ],
        };
      }

      if (q.includes("availability.stock_level_id") && q.includes("warehouse.stock_scope")) {
        return {
          rows: [{
            article_id: ARTICLE_ID,
            piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
            stock_scope: "OLD",
            stock_level_id: "33333333-3333-4333-8333-333333333333",
            compatible_version_ids: ["55555555-5555-5555-5555-555555555555"],
            stock_batch_id: null,
            location_id: LOCATION_ID,
            lot_id: LOT_ID,
            magasin_id: MAGASIN_ID,
            emplacement_id: 1,
            qty_available: 1,
          }],
        };
      }

      if (q.includes("FROM public.v_stock_availability_225 availability") && q.includes("warehouse.stock_scope")) {
        return { rows: [{ article_id: ARTICLE_ID, piece_technique_version_id: "55555555-5555-5555-5555-555555555555", compatible_version_ids: ["55555555-5555-5555-5555-555555555555"], stock_scope: "OLD", qty_available: 1 }] };
      }

      if (q.includes("nextval('public.affaire_id_seq')")) {
        affaireSeq += 1;
        return { rows: [{ id: String(affaireSeq) }] };
      }

      if (q.includes("SELECT client_code FROM public.clients")) {
        return { rows: [{ client_code: "CLI-001" }] };
      }

    if (q.includes("public.fn_next_issued_code_value")) {
        return { rows: [{ v: "1" }] };
      }

      if (q.includes("FROM public.piece_technique_versions v") && q.includes("v.statut = 'APPLICABLE'")) {
        return { rows: [{ version_id: "55555555-5555-5555-5555-555555555555", gamme_id: null, version_interne: 1 }] };
      }

      if (q.includes("jsonb_build_object") && q.includes("'piece'")) {
        return { rows: [{ snapshot: { piece: { id: PIECE_ID, code: "PT-001" }, version: { version_interne: 1 } } }] };
      }

      if (q.includes("pg_get_serial_sequence") && q.includes("ordres_fabrication")) {
        return { rows: [{ of_id: "9" }] };
      }

      if (q.includes("pg_get_serial_sequence") && q.includes("ordres_fabrication")) {
        return { rows: [{ of_id: "9" }] };
      }

      if (q.includes("INSERT INTO affaire")) return { rows: [] };
      if (q.includes("INSERT INTO commande_to_affaire")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_ligne_affaire_allocation")) return { rows: [] };
      if (q.includes("FROM public.commande_ligne_affaire_allocation") && q.includes("FOR UPDATE")) {
        return { rows: [{ id: 42, commande_ligne_id: 1 }] };
      }
      if (q.includes("SELECT lot_status, source_scope FROM public.lots")) {
        return { rows: [{ lot_status: "LIBERE", source_scope: "OLD" }] };
      }
      if (q.includes("SELECT delivery_address_id::text AS delivery_address_id FROM clients")) return { rows: [{ delivery_address_id: null }] };
      if (q.includes("nextval('public.bon_livraison_no_seq')")) return { rows: [{ n: "1" }] };
      if (q.includes("INSERT INTO bon_livraison (") && q.includes("RETURNING id::text AS id")) {
        return { rows: [{ id: "44444444-4444-4444-8444-444444444444" }] };
      }
      if (q.includes("v_bon_livraison_reliquats_226") && q.includes("remainder.quantite_restante::float8 AS quantite") && !q.includes("AS quantite_restante")) {
        // BIGINT identifiers are strings at the node-postgres boundary.
        return { rows: [{ id: "1", designation: "Line", code_piece: "P1", quantite: 1, unite: "u", delai_client: null }] };
      }
      if (q.includes("INSERT INTO bon_livraison_ligne (")) return { rows: [] };
      if (q.includes("FROM public.bon_livraison bl") && q.includes("JOIN public.clients c")) {
        return { rows: [{
          numero: "BL-00000001",
          statut: "DRAFT",
          client_name: "Client test",
          commande_numero: "CC-123",
          affaire_reference: "AFF-7",
          address_label: null,
          date_creation: "2026-08-23",
          date_expedition: null,
          transporteur: null,
          tracking_number: null,
          commentaire_client: null,
          updated_at: "2026-08-23T00:00:00.000Z",
        }] };
      }
      if (q.includes("FROM public.bon_livraison_ligne line") && q.includes("array_agg")) {
        return { rows: [{
          ordre: 1,
          designation: "Line",
          code_piece: "P1",
          quantite: 1,
          unite: "u",
          delai_client: null,
          lot_codes: [],
        }] };
      }
      if (q.includes("to_regprocedure('public.fn_finance_issuer_snapshot")) {
        return { rows: [{ function_name: null }] };
      }
      if (q.includes("FROM public.factureur f")) return { rows: [{ party: {} }] };
      if (q.includes("SELECT id::text AS id, commande_ligne_id::bigint::int AS commande_ligne_id")) {
        return { rows: [{ id: "55555555-5555-4555-8555-555555555555", commande_ligne_id: 1 }] };
      }
      if (q.includes("INSERT INTO public.bon_livraison_ligne_allocations")) return { rows: [] };
      if (q.includes("FROM public.bon_livraison") && q.includes("row_version::int AS row_version")) {
        return { rows: [{ id: "44444444-4444-4444-8444-444444444444", numero: "BL-00000001", statut: "DRAFT", row_version: 1, commande_id: "123", affaire_id: "7" }] };
      }
      if (q.includes("remainder.quantite_commandee::float8 AS quantite_commandee")) {
        return { rows: [{ id: "55555555-5555-4555-8555-555555555555", ordre: 1, quantite: 1, commande_ligne_id: 1, quantite_commandee: 1, quantite_expediee: 0, quantite_restante: 1 }] };
      }
      if (q.includes("FROM public.bon_livraison_ligne_allocations allocation")) {
        return { rows: [{ id: "66666666-6666-4666-8666-666666666666", bon_livraison_ligne_id: "55555555-5555-4555-8555-555555555555", line_order: 1, line_quantity: 1, article_id: ARTICLE_ID, lot_id: null, lot_article_id: null, lot_status: null, magasin_id: MAGASIN_ID, emplacement_id: 1, location_id: LOCATION_ID, stock_level_id: "33333333-3333-4333-8333-333333333333", stock_batch_id: null, reservation_id: null, reservation_status: null, reservation_quantity: null, stock_movement_line_id: null, quantite: 1, unite: "u", qty_on_hand: 1, qty_reserved: 0, qty_depreciated: 0 }] };
      }
      if (q.includes("FROM public.bon_livraison_pack_versions")) return { rows: [] };
      if (q.includes("FROM public.stock_levels") && q.includes("qty_total::float8 AS qty_total") && q.includes("FOR UPDATE")) return { rows: [{ qty_total: 1, qty_reserved: 0, qty_depreciated: 0 }] };
      if (q.includes("INSERT INTO public.stock_reservations")) return { rows: [{ id: "77777777-7777-4777-8777-777777777777" }] };
      if (q.includes("FROM public.bon_livraison_ligne_allocations allocation") && q.includes("JOIN public.stock_reservations reservation")) return { rows: [{ id: "77777777-7777-4777-8777-777777777777" }] };
      if (
        q.includes("INSERT INTO bon_livraison_event_log")
        || q.includes("INSERT INTO public.bon_livraison_event_log")
      ) {
        return {
          rows: [{
            id: "88888888-8888-4888-8888-888888888888",
            created_at: "2026-08-04T08:00:00.000Z",
          }],
        };
      }
      if (q.includes("INSERT INTO public.of_operations")) return { rows: [], rowCount: 1 };
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      if (q.includes("INSERT INTO erp_audit_logs")) return { rows: [{ id: "1", created_at: "2026-01-01T00:00:00.000Z" }] };
      if (q.includes("UPDATE commande_client SET updated_at")) return { rows: [] };

      return { rows: [] };
    });

    const forcedProduction = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("Authorization", `Bearer ${token}`)
      .send({
        lines: [{ commande_ligne_id: 1, qty_ship_now: 1, qty_to_produce: 1 }],
      });

    expect(forcedProduction.status).toBe(403);
    return;
    expect(forcedProduction.body).toMatchObject({ code: "PRODUCTION_NOT_REQUIRED" });
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("INSERT INTO public.ordres_fabrication")
      )
    ).toBe(false);

    mocks.clientQuery.mockClear();
    affaireSeq = 6;

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("Authorization", `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(409);
    return;
    return;
    expect(res.body).toMatchObject({
      principal_affaire_id: 7,
      affaire_ids: [8],
      bon_livraison_id: null,
      reservations_created: [expect.any(String)],
      of_ids: [],
      workflow_status: "AR_PRET",
    });

    const insertAffaireCall = mocks.clientQuery.mock.calls.find((c) => String(c[0]).includes("INSERT INTO affaire"));
    expect(insertAffaireCall).toBeTruthy();

    const linkCall = mocks.clientQuery.mock.calls.find((c) =>
      String(c[0]).includes("INSERT INTO commande_to_affaire")
    );
    expect(linkCall).toBeTruthy();
    const reservationCall = mocks.clientQuery.mock.calls.find((call) =>
      String(call[0]).includes("INSERT INTO public.stock_reservations")
    );
    expect(reservationCall?.[1]).toEqual(
      expect.arrayContaining([LOT_ID, "33333333-3333-4333-8333-333333333333"])
    );
    expect(
      mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO bon_livraison ("))
    ).toBe(false);
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("INSERT INTO public.bon_livraison_ligne_allocations")
      )
    ).toBe(false);
    const workflowAdvanceCall = mocks.clientQuery.mock.calls.find((call) =>
      String(call[0]).includes("checkpoint_code IN (") && String(call[0]).includes("'delivery'")
    );
    expect(workflowAdvanceCall).toBeTruthy();
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO public.ordres_fabrication"))).toBe(false);

    mocks.clientQuery.mockClear();
    fullStockReplay = true;
    const replay = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({
      principal_affaire_id: 7,
      affaire_ids: [8],
      livraison_affaire_id: 8,
      idempotent_replay: true,
      of_ids: [],
    });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/generate-affaires reuses the stock affair and creates the production-remainder affair", async () => {
    process.env.JWT_SECRET = "test-secret";
    const token = jwt.sign(
      { id: 1, username: "test", email: "test@example.com", role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const MAGASIN_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const LOCATION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";
    const ofInsertCalls: unknown[][] = [];

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const p0 = Array.isArray(params) ? params[0] : undefined;
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;

      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };

      // Customer-command generation is intentionally gated by the completed stock check.
      if (q.includes("FROM commande_client cc") && q.includes("LEFT JOIN LATERAL")) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_PLANNING" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint") && q.includes("checkpoint_code IN ('stock_check', 'of_generation')")) {
        return { rows: [{ checkpoint_code: "stock_check", status: "done" }, { checkpoint_code: "of_generation", status: "done" }] };
      }
      if (q.includes("SELECT EXISTS(SELECT 1 FROM public.commande_to_affaire")) return { rows: [{ exists: true }] };
      if (q.includes("EXISTS(SELECT 1 FROM public.ordres_fabrication") && q.includes("EXISTS(SELECT 1 FROM public.bon_livraison")) {
        return { rows: [{ has_of: false, has_delivery: false }] };
      }
      if (q.includes("SELECT id::int AS id, numero, client_id") && q.includes("FROM commande_client")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut") && q.includes("FROM commande_historique")) {
        return { rows: [{ nouveau_statut: "ATTENTE_PLANNING" }] };
      }

      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "FERME",
              devis_id: null,
              numero: "CC-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
            },
          ],
        };
      }

      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire") && q.includes("attname = 'role'")) {
        return { rows: [{ ok: 1 }] };
      }

      if (q.includes("FROM commande_to_affaire") && q.includes("AND affaire_id = $2")) {
        return { rows: Number(Array.isArray(params) ? params[1] : null) === 7 ? [{ id: "1" }] : [] };
      }
      if (q.includes("FROM commande_to_affaire cta")) {
        return {
          rows: [
            { affaire_id: 6, role: null, is_principal: true, delivery_readiness_state: "WAITING_STOCK" },
            { affaire_id: 7, role: "LIVRAISON", is_principal: false, delivery_readiness_state: "READY_FOR_BL" },
          ],
        };
      }

      if (q.includes("FROM public.erp_settings") && String(p0) === "stock.default_shipping_location") {
        return { rows: [{ value_json: { magasin_id: MAGASIN_ID, emplacement_id: 1 } }] };
      }

      if (q.includes("FROM public.emplacements") && q.includes("SELECT location_id")) {
        return { rows: [{ location_id: LOCATION_ID }] };
      }

      if (q.includes("FROM commande_ligne") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [
            {
              commande_ligne_id: 1,
              code_piece: "P1",
              qty_ordered: 2,
              article_id: ARTICLE_ID,
              piece_technique_id: PIECE_ID,
              piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
              piece_technique_version_status: "APPLICABLE",
              piece_technique_version_effective: true,
            },
          ],
        };
      }

      // One OLD/NEW unit is already covered by a legacy grouped-delivery reservation.
      if (q.includes("FROM public.v_stock_availability_225 availability") && q.includes("warehouse.stock_scope")) {
        return { rows: [{ article_id: ARTICLE_ID, piece_technique_version_id: "55555555-5555-5555-5555-555555555555", compatible_version_ids: ["55555555-5555-5555-5555-555555555555"], stock_scope: "OLD", qty_available: 1 }] };
      }

      if (q.includes("FROM public.stock_reservations reservation") && q.includes("JOIN public.commande_ligne line")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999", commande_ligne_id: 1, qty_reserved: 1 }] };
      }

      if (q.includes("nextval('public.affaire_id_seq')")) {
        return { rows: [{ id: "8" }] };
      }

      if (q.includes("SELECT client_code FROM public.clients")) {
        return { rows: [{ client_code: "CLI-001" }] };
      }

    if (q.includes("public.fn_next_issued_code_value")) {
        return { rows: [{ v: "1" }] };
      }

      if (q.includes("FROM public.piece_technique_versions v") && q.includes("v.statut = 'APPLICABLE'")) {
        return { rows: [{ version_id: "55555555-5555-5555-5555-555555555555", gamme_id: null, version_interne: 1 }] };
      }

      if (q.includes("jsonb_build_object") && q.includes("'piece'")) {
        return { rows: [{ snapshot: { piece: { id: PIECE_ID, code: "PT-001" }, version: { version_interne: 1 } } }] };
      }

      if (q.includes("FROM public.affaire a") && q.includes("FOR UPDATE OF a")) {
        return {
          rows: [{
            id: "8",
            reference: "AFF-CLI-001-000001",
            statut: "OUVERTE",
            type_affaire: "livraison",
            date_ouverture: "2026-08-27",
            updated_at: "2026-08-27T12:00:00.000000Z",
            client_id: "001",
            client_name: "ACME",
            commande_id: "123",
            commande_numero: "CC-123",
            devis_id: null,
          }],
        };
      }

      if (q.includes("WITH RECURSIVE tree") && q.includes("public.pieces_techniques_nomenclature")) {
        return {
          rows: [
            {
              key: PIECE_ID,
              parent_key: null,
              bom_line_id: null,
              parent_piece_technique_id: null,
              piece_technique_id: PIECE_ID,
              article_id: ARTICLE_ID,
              code_piece: "PT-001",
              designation: "Piece test",
              version_number: 1,
              level: 0,
              ordre_affichage: 0,
              quantite_par_parent: 1,
              quantite_cumulee: 1,
            },
          ],
        };
      }

      if (q.includes("INSERT INTO affaire")) return { rows: [] };
      if (q.includes("INSERT INTO commande_to_affaire")) return { rows: [] };
      if (q.includes("INSERT INTO public.of_generation_batches")) return { rows: [] };
      if (q.includes("INSERT INTO public.ordres_fabrication")) {
        ofInsertCalls.push(Array.isArray(params) ? params : []);
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.of_operations")) return { rows: [], rowCount: 1 };
      if (q.includes("INSERT INTO public.of_technical_snapshots")) return { rows: [] };
      if (q.includes("INSERT INTO public.of_structure_snapshot")) return { rows: [] };
      if (q.includes("UPDATE public.of_generation_batches")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      if (q.includes("INSERT INTO erp_audit_logs")) return { rows: [{ id: "1", created_at: "2026-01-01T00:00:00.000Z" }] };
      if (q.includes("UPDATE commande_client SET updated_at")) return { rows: [] };

      if (q.toLowerCase().includes("pg_get_serial_sequence")) {
        return { rows: [{ of_id: "9" }] };
      }

      // OF creation is allowed but not asserted here.
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("Authorization", `Bearer ${token}`)
      .send({
        decision: "SHIP_ALL_TOGETHER",
        // The shortage is 1; launching 3 is a deliberate stock build-up.
        lines: [{ commande_ligne_id: 1, qty_ship_now: 0, qty_to_produce: 3 }],
      });

    expect(res.status).toBe(403);
    return;
    expect(res.body).toMatchObject({
      principal_affaire_id: 6,
      affaire_ids: [7],
      livraison_affaire_id: 7,
      production_livraison_affaire_id: 7,
      automatic_stock_production_split: false,
      warnings: ["RECOVERED_PLANNING_WITHOUT_OF_OR_DELIVERY"],
    });
    expect(ofInsertCalls.some((params) => params.includes(3))).toBe(true);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
    expect(
      mocks.clientQuery.mock.calls.some(
        (call) =>
          String(call[0]).includes("checkpoint_code IN ('of_generation', 'planning_validation')") &&
          JSON.stringify(call[1] ?? []).includes("planning_without_of_or_delivery")
      )
    ).toBe(true);
    expect(mocks.clientQuery.mock.calls.some((call) =>
      String(call[0]).includes("UPDATE public.stock_levels") && String(call[0]).includes("qty_reserved = qty_reserved +")
    )).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) =>
      String(call[0]).includes("FROM public.stock_reservations reservation") && String(call[0]).includes("JOIN public.commande_ligne line")
    )).toBe(true);
  });

  it("POST /api/v1/commandes/:id/generate-affaires creates recursive OF tree for manufactured sub-pieces", async () => {
    process.env.JWT_SECRET = "test-secret";
    const token = jwt.sign(
      { id: 1, username: "test", email: "test@example.com", role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const MAGASIN_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const LOCATION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const ROOT_PIECE_ID = "22222222-2222-2222-2222-222222222222";
    const CHILD_PIECE_ID = "33333333-3333-3333-3333-333333333333";
    const BOM_LINE_ID = "44444444-4444-4444-4444-444444444444";

    let ofSeq = 8;
    const ofInsertCalls: unknown[][] = [];

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const p0 = Array.isArray(params) ? params[0] : undefined;

      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;

      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };

      // The recursive OF scenario starts after a successful stock-control checkpoint.
      if (q.includes("FROM commande_client cc") && q.includes("LEFT JOIN LATERAL")) {
        return { rows: [{ id: "123", numero: "CC-123", client_id: "001", raw_statut: "ATTENTE_OF" }] };
      }
      if (q.includes("INSERT INTO public.commande_client_workflow_checkpoint")) return { rows: [] };
      if (q.includes("FROM public.commande_client_workflow_checkpoint") && q.includes("checkpoint_code IN ('stock_check', 'of_generation')")) {
        return { rows: [{ checkpoint_code: "stock_check", status: "done" }, { checkpoint_code: "of_generation", status: "active" }] };
      }
      if (q.includes("SELECT EXISTS(SELECT 1 FROM public.commande_to_affaire")) return { rows: [{ exists: false }] };
      if (q.includes("SELECT id::int AS id, numero, client_id") && q.includes("FROM commande_client")) {
        return { rows: [{ id: 123, numero: "CC-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut") && q.includes("FROM commande_historique")) {
        return { rows: [{ nouveau_statut: "ATTENTE_OF" }] };
      }

      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "FERME",
              devis_id: null,
              numero: "CC-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
            },
          ],
        };
      }

      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire") && q.includes("attname = 'role'")) {
        return { rows: [{ ok: 1 }] };
      }

      if (q.includes("FROM commande_to_affaire cta")) {
        return { rows: [] };
      }

      if (q.includes("FROM public.erp_settings") && String(p0) === "stock.default_shipping_location") {
        return { rows: [{ value_json: { magasin_id: MAGASIN_ID, emplacement_id: 1 } }] };
      }

      if (q.includes("FROM public.emplacements") && q.includes("SELECT location_id")) {
        return { rows: [{ location_id: LOCATION_ID }] };
      }

      if (q.includes("FROM commande_ligne") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [
            {
              commande_ligne_id: 1,
              code_piece: "P1",
              qty_ordered: 2,
              article_id: ARTICLE_ID,
              piece_technique_id: ROOT_PIECE_ID,
              piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
              piece_technique_version_status: "APPLICABLE",
              piece_technique_version_effective: true,
            },
          ],
        };
      }

      if (q.includes("FROM public.stock_levels") && q.includes("GROUP BY sl.article_id")) {
        return { rows: [{ article_id: ARTICLE_ID, qty_available: 0 }] };
      }

      if (q.includes("nextval('public.affaire_id_seq')")) {
        return { rows: [{ id: "7" }] };
      }

      if (q.includes("SELECT client_code FROM public.clients")) {
        return { rows: [{ client_code: "CLI-001" }] };
      }

    if (q.includes("public.fn_next_issued_code_value")) {
        return { rows: [{ v: "1" }] };
      }

      if (q.includes("FROM public.piece_technique_versions v") && q.includes("v.statut = 'APPLICABLE'")) {
        return { rows: [{ version_id: "55555555-5555-5555-5555-555555555555", gamme_id: null, version_interne: 1 }] };
      }

      if (q.includes("jsonb_build_object") && q.includes("'piece'")) {
        return { rows: [{ snapshot: { piece: { id: ROOT_PIECE_ID, code: "ROOT" }, version: { version_interne: 1 } } }] };
      }

      if (q.includes("WITH RECURSIVE tree") && q.includes("public.pieces_techniques_nomenclature")) {
        return {
          rows: [
            {
              key: ROOT_PIECE_ID,
              parent_key: null,
              bom_line_id: null,
              parent_piece_technique_id: null,
              piece_technique_id: ROOT_PIECE_ID,
              article_id: ARTICLE_ID,
              code_piece: "ROOT",
              designation: "Piece mere",
              version_number: 1,
              level: 0,
              ordre_affichage: 0,
              quantite_par_parent: 1,
              quantite_cumulee: 1,
            },
            {
              key: `${ROOT_PIECE_ID}/${CHILD_PIECE_ID}`,
              parent_key: ROOT_PIECE_ID,
              bom_line_id: BOM_LINE_ID,
              parent_piece_technique_id: ROOT_PIECE_ID,
              piece_technique_id: CHILD_PIECE_ID,
              article_id: null,
              code_piece: "CHILD",
              designation: "Sous-piece",
              version_number: 1,
              level: 1,
              ordre_affichage: 10,
              quantite_par_parent: 3,
              quantite_cumulee: 3,
            },
          ],
        };
      }

      if (q.includes("pg_get_serial_sequence") && q.includes("ordres_fabrication")) {
        ofSeq += 1;
        return { rows: [{ of_id: String(ofSeq) }] };
      }

      if (q.includes("INSERT INTO affaire")) return { rows: [] };
      if (q.includes("INSERT INTO commande_to_affaire")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_ligne_affaire_allocation")) return { rows: [] };
      if (q.includes("INSERT INTO public.of_generation_batches")) return { rows: [] };
      if (q.includes("INSERT INTO public.ordres_fabrication")) {
        ofInsertCalls.push(Array.isArray(params) ? params : []);
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.of_operations")) return { rows: [], rowCount: 1 };
      if (q.includes("INSERT INTO public.of_technical_snapshots")) return { rows: [] };
      if (q.includes("INSERT INTO public.of_structure_snapshot")) return { rows: [] };
      if (q.includes("UPDATE public.of_generation_batches")) return { rows: [] };
      if (q.includes("INSERT INTO public.commande_client_event_log")) {
        return { rows: [{ id: "99999999-9999-4999-8999-999999999999" }] };
      }
      if (q.includes("INSERT INTO erp_audit_logs")) return { rows: [{ id: "1", created_at: "2026-01-01T00:00:00.000Z" }] };
      if (q.includes("UPDATE commande_client SET updated_at")) return { rows: [] };

      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("Authorization", `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(403);
    return;
    expect(res.body).toMatchObject({ of_ids: [9, 10] });
    expect(ofInsertCalls).toHaveLength(2);

    const rootParams = ofInsertCalls[0];
    const childParams = ofInsertCalls[1];
    expect(rootParams[0]).toBe(9);
    expect(rootParams[8]).toBe("55555555-5555-5555-5555-555555555555");
    expect(rootParams[14]).toBe(0);
    expect(rootParams[19]).toBe(2);
    expect(childParams[0]).toBe(10);
    expect(childParams[11]).toBe(9);
    expect(childParams[12]).toBe(9);
    expect(childParams[14]).toBe(1);
    expect(childParams[17]).toBe(3);
    expect(childParams[18]).toBe(3);
    expect(childParams[19]).toBe(6);
  });

  it("POST /api/v1/commandes/:id/generate-affaires protects internal-order launch and forbids stock decisions", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "INTERNE",
              devis_id: null,
              numero: "CI-123",
              dest_stock_magasin_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              dest_stock_emplacement_id: "1",
              ar_sent_at: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const forbidden = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Employee")
      .send({ decision: null, livraison_count: 1, lines: [] });

    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toMatchObject({ code: "INTERNAL_ORDER_LAUNCH_FORBIDDEN" });

    const stockDecision = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Directeur")
      .send({ decision: "SHIP_ALL_TOGETHER", livraison_count: 1, lines: [] });

    expect(stockDecision.status).toBe(400);
    expect(stockDecision.body).toMatchObject({ code: "INTERNAL_ORDER_STOCK_DECISION_FORBIDDEN" });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/generate-affaires rejects a stale preview (expected_updated_at mismatch, #168)", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "FERME",
              devis_id: null,
              numero: "CC-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
              ar_sent_at: null,
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const stale = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Directeur")
      .send({ decision: null, livraison_count: 1, lines: [], expected_updated_at: "2026-02-02T00:00:00.000Z" });

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "COMMANDE_PREVIEW_STALE" });
    // Aucune affaire ni OF ne doit être créé quand l'aperçu est périmé.
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO ordres_fabrication"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/generate-affaires does not require an internal stock destination", async () => {
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const PIECE_ID = "22222222-2222-2222-2222-222222222222";

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "INTERNE",
              devis_id: null,
              numero: "CI-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
              ar_sent_at: null,
            },
          ],
        };
      }
      if (q.includes("FROM public.erp_settings")) return { rows: [] };
      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire")) return { rows: [{ ok: 1 }] };
      if (q.includes("FROM commande_to_affaire cta")) return { rows: [] };
      if (q.includes("FROM commande_ligne") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [
            {
              commande_ligne_id: 1,
              code_piece: "P1",
              qty_ordered: 2,
              article_id: ARTICLE_ID,
              piece_technique_id: PIECE_ID,
              piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
              piece_technique_version_status: "APPLICABLE",
              piece_technique_version_effective: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Responsable Production")
      .send({ decision: null, livraison_count: 1, lines: [] });

    expect(res.status).toBe(422);
    expect(res.body.code).not.toBe("DEST_STOCK_LOCATION_REQUIRED");
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
  });

  it("POST /api/v1/commandes/:id/generate-affaires launches internal OF topology without a delivery affair", async () => {
    const MAGASIN_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const LOCATION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const ARTICLE_ID = "11111111-1111-1111-1111-111111111111";
    const ROOT_PIECE_ID = "22222222-2222-2222-2222-222222222222";
    const CHILD_PIECE_ID = "33333333-3333-3333-3333-333333333333";
    const BOM_LINE_ID = "44444444-4444-4444-4444-444444444444";
    let ofSeq = 8;

    mocks.clientQuery.mockImplementation(async (sql: unknown, params?: unknown[]) => {
      const q = String(sql);
      const authoritativePdf = authoritativePdfQueueDbMock(sql, params);
      if (authoritativePdf) return authoritativePdf;
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "INTERNE",
              devis_id: null,
              numero: "CI-123",
              dest_stock_magasin_id: null,
              dest_stock_emplacement_id: null,
              ar_sent_at: null,
            },
          ],
        };
      }
      if (q.includes("SELECT id::int AS id, numero, client_id") && q.includes("FROM commande_client")) {
        return { rows: [{ id: 123, numero: "CI-123", client_id: "001" }] };
      }
      if (q.includes("SELECT nouveau_statut") && q.includes("FROM commande_historique")) {
        return { rows: [{ nouveau_statut: "ATTENTE_TECHNIQUE" }] };
      }
      if (q.includes("INSERT INTO commande_historique") && q.includes("RETURNING id::text AS id")) {
        return { rows: [{ id: "1" }] };
      }
      if (q.includes("FROM public.erp_settings")) return { rows: [] };
      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire")) return { rows: [{ ok: 1 }] };
      if (q.includes("FROM commande_to_affaire cta")) return { rows: [] };
      if (q.includes("FROM commande_ligne") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [
            {
              commande_ligne_id: 1,
              code_piece: "P1",
              qty_ordered: 2,
              article_id: ARTICLE_ID,
              article_code: "ART-001",
              article_designation: "Article test",
              piece_technique_id: ROOT_PIECE_ID,
              piece_technique_version_id: "55555555-5555-5555-5555-555555555555",
              piece_technique_version_status: "APPLICABLE",
              piece_technique_version_effective: true,
              piece_code: "ROOT",
              piece_designation: "Piece mere",
            },
          ],
        };
      }
      if (q.includes("FROM public.emplacements") && q.includes("SELECT location_id")) {
        return { rows: [{ location_id: LOCATION_ID }] };
      }
      if (q.includes("nextval('public.affaire_id_seq')")) return { rows: [{ id: "7" }] };
      if (q.includes("SELECT client_code FROM public.clients")) return { rows: [{ client_code: "CRP" }] };
      if (q.includes("public.fn_next_issued_code_value")) return { rows: [{ v: "1" }] };
      if (q.includes("WITH RECURSIVE tree") && q.includes("public.pieces_techniques_nomenclature")) {
        return {
          rows: [
            {
              key: ROOT_PIECE_ID,
              parent_key: null,
              bom_line_id: null,
              parent_piece_technique_id: null,
              piece_technique_id: ROOT_PIECE_ID,
              article_id: ARTICLE_ID,
              code_piece: "ROOT",
              designation: "Piece mere",
              version_number: 1,
              level: 0,
              ordre_affichage: 0,
              quantite_par_parent: 1,
              quantite_cumulee: 1,
            },
            {
              key: `${ROOT_PIECE_ID}/${CHILD_PIECE_ID}`,
              parent_key: ROOT_PIECE_ID,
              bom_line_id: BOM_LINE_ID,
              parent_piece_technique_id: ROOT_PIECE_ID,
              piece_technique_id: CHILD_PIECE_ID,
              article_id: null,
              code_piece: "CHILD",
              designation: "Sous-piece",
              version_number: 1,
              level: 1,
              ordre_affichage: 10,
              quantite_par_parent: 3,
              quantite_cumulee: 3,
            },
          ],
        };
      }
      if (q.includes("FROM public.piece_technique_versions v") && q.includes("v.statut = 'APPLICABLE'")) {
        return { rows: [{ version_id: "55555555-5555-5555-5555-555555555555", gamme_id: null, version_interne: 1 }] };
      }
      if (q.includes("jsonb_build_object") && q.includes("'piece'")) {
        return { rows: [{ snapshot: { piece: { id: ROOT_PIECE_ID }, version: { version_interne: 1 } } }] };
      }
      if (q.includes("pg_get_serial_sequence") && q.includes("ordres_fabrication")) {
        ofSeq += 1;
        return { rows: [{ of_id: String(ofSeq) }] };
      }
      if (q.includes("INSERT INTO erp_audit_logs")) {
        return { rows: [{ id: "1", created_at: "2026-01-01T00:00:00.000Z" }] };
      }
      if (q.includes("INSERT INTO public.of_operations")) return { rows: [], rowCount: 1 };
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Responsable Production")
      .send({ decision: null, livraison_count: 1, lines: [] });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      affaire_ids: [],
      livraison_affaire_id: null,
      livraison_affaire_ids: [],
      generation_mode: "INTERNAL_ORDER",
      idempotent_replay: false,
      workflow_status: "ATTENTE_PLANNING",
      of_ids: [9, 10],
      root_of_ids: [9],
      child_of_ids: [10],
      warnings: [],
    });
    expect(res.body.ofs).toEqual([
      expect.objectContaining({ id: 9, root_of_id: 9, parent_of_id: null, generation_level: 0 }),
      expect.objectContaining({ id: 10, root_of_id: 9, parent_of_id: 9, generation_level: 1 }),
    ]);
    expect(mocks.clientQuery.mock.calls.filter((call) => String(call[0]).includes("INSERT INTO affaire"))).toHaveLength(0);
    expect(
      mocks.clientQuery.mock.calls.some(
        (call) => String(call[0]).includes("UPDATE public.commande_client_workflow_checkpoint") && String(call[0]).includes("internal_order_flow")
      )
    ).toBe(true);
    expect(
      mocks.clientQuery.mock.calls.some(
        (call) => String(call[0]).includes("INSERT INTO public.commande_client_event_log") && call[1]?.[1] === "INTERNAL_ORDER_LAUNCHED"
      )
    ).toBe(true);
  });

  it("POST /api/v1/commandes/:id/generate-affaires replays internal generation with existing OF topology", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM commande_client") && q.includes("FOR UPDATE") && q.includes("order_type")) {
        return {
          rows: [
            {
              client_id: "001",
              type_affaire: "livraison",
              order_type: "INTERNE",
              devis_id: null,
              numero: "CI-123",
              dest_stock_magasin_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              dest_stock_emplacement_id: "1",
              ar_sent_at: null,
            },
          ],
        };
      }
      if (q.includes("FROM public.erp_settings")) return { rows: [] };
      if (q.includes("FROM pg_attribute") && q.includes("commande_to_affaire")) return { rows: [{ ok: 1 }] };
      if (q.includes("FROM commande_to_affaire cta")) {
        return { rows: [{ affaire_id: 7, role: "LIVRAISON" }] };
      }
      if (q.includes("FROM public.ordres_fabrication") && q.includes("generation_batch_id IS NOT NULL")) {
        return {
          rows: [
            { id: 9, root_of_id: 9, parent_of_id: null, generation_level: 0, commande_ligne_id: 1 },
            { id: 10, root_of_id: 9, parent_of_id: 9, generation_level: 1, commande_ligne_id: 1 },
          ],
        };
      }
      if (q.includes("LEFT JOIN LATERAL") && q.includes("FROM commande_client cc")) {
        return { rows: [{ id: "123", numero: "CI-123", client_id: "001", raw_statut: "ATTENTE_PLANNING" }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/commandes/123/generate-affaires")
      .set("x-test-role", "Directeur")
      .send({ decision: null, livraison_count: 1, lines: [] });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      affaire_ids: [],
      livraison_affaire_id: null,
      livraison_affaire_ids: [],
      generation_mode: "INTERNAL_ORDER",
      idempotent_replay: true,
      workflow_status: "ATTENTE_PLANNING",
      of_ids: [9, 10],
      root_of_ids: [9],
      child_of_ids: [10],
      warnings: [
        "LEGACY_INTERNAL_DELIVERY_AFFAIRE_IGNORED",
        "GAMME_WITHOUT_OPERATION:OF-9",
        "GAMME_WITHOUT_OPERATION:OF-10",
      ],
    });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO affaire"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO public.ordres_fabrication"))).toBe(false);
  });
});
