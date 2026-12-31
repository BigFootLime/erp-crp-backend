import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

const mocks = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  clientQuery: vi.fn(),
  clientRelease: vi.fn(),
  currentRole: { value: "Administrateur Systeme et Reseau" },
  readBars: vi.fn(),
  confirmBars: vi.fn(),
}));

vi.mock('../module/stock/services/material-bars.service', () => ({
  readMaterialBarInventory: mocks.readBars,
  confirmMaterialBarInventory: mocks.confirmBars,
}));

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

vi.mock("../shared/authoritative-documents/authoritative-document.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/authoritative-documents/authoritative-document.service")>()),
  queueCreationPdfArchive: vi.fn(),
}));

vi.mock("../module/auth/middlewares/auth.middleware", () => ({
  authenticateToken: (req: { user?: { id: number; role: string } }, _res: unknown, next: () => void) => {
    req.user = { id: 1, role: mocks.currentRole.value };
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
import { queueCreationPdfArchive } from "../shared/authoritative-documents/authoritative-document.service";

beforeEach(() => {
  mocks.poolQuery.mockReset();
  mocks.poolConnect.mockReset();
  mocks.clientQuery.mockReset();
  mocks.clientRelease.mockReset();
  mocks.readBars.mockReset();
  mocks.confirmBars.mockReset();
  vi.mocked(queueCreationPdfArchive).mockReset();
  mocks.currentRole.value = "Administrateur Systeme et Reseau";

  mocks.poolConnect.mockResolvedValue({
    query: mocks.clientQuery,
    release: mocks.clientRelease,
  });
});

describe("/api/v1/stock", () => {
  it("creates a multi-standard nuance, returns its chosen title, converts density and audits correspondences", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes("INSERT INTO public.stock_nuances")) return { rows: [{ id: 81 }] };
      return { rows: [] };
    });
    const response = await request(app).post("/api/v1/stock/matiere-nuances").send({ norme_fr: "FR-DEMO", norme_en: "EN-DEMO", norme_werkstoff: "1.4404", norme_usa: "USA-DEMO", designation_principale: "WERKSTOFF", densite: 7850 });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ id: 81, code: "1-4404", libelle: "1.4404", designation_principale: "WERKSTOFF", norme_en: "EN-DEMO", densite: 7850 });
    const insert = mocks.clientQuery.mock.calls.find(call => String(call[0]).includes("INSERT INTO public.stock_nuances"));
    expect(insert?.[1]).toEqual(["1-4404", "", 7.85, true, "FR-DEMO", "EN-DEMO", "1.4404", "USA-DEMO", "WERKSTOFF"]);
    expect(mocks.clientQuery.mock.calls.some(call => String(call[0]).includes("audit_logs"))).toBe(true);
    expect(mocks.clientQuery).toHaveBeenCalledWith("COMMIT");
  });

  it("rejects missing standards before connecting and reports concurrent uniqueness violations as 409", async () => {
    const invalid = await request(app).post("/api/v1/stock/matiere-nuances").send({ code: "OLD-FORMAT" });
    expect(invalid.status).toBe(400);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes("INSERT INTO public.stock_nuances")) throw Object.assign(new Error("duplicate"), { code: "23505" });
      return { rows: [] };
    });
    const duplicate = await request(app).post("/api/v1/stock/matiere-nuances").send({ norme_usa: "USA-DEMO" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("DUPLICATE_NUANCE");
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("updates the primary designation without renaming its code and rejects clearing the primary standard", async () => {
    const previous = { id: 82, code: "OLD", designation_principale: "EN", norme_en: "EN-DEMO", norme_usa: "USA-DEMO" };
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query.includes("SELECT to_jsonb")) return { rows: [{ row: previous }] };
      if (query.includes("FROM public.stock_nuances n LEFT JOIN")) return { rows: [{ ...previous, designation_principale: "USA", densite: null, etat_ids: [] }] };
      return { rows: [] };
    });
    const updated = await request(app).patch("/api/v1/stock/matiere-nuances/82").send({ designation_principale: "USA" });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ code: "OLD", libelle: "USA-DEMO", norme_en: "EN-DEMO" });
    const update = mocks.clientQuery.mock.calls.find(call => String(call[0]).includes("UPDATE public.stock_nuances"));
    expect(String(update?.[0])).not.toContain("code =");
    const invalid = await request(app).patch("/api/v1/stock/matiere-nuances/82").send({ norme_en: null });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("NUANCE_PRIMARY_REQUIRED");
    const rename = await request(app).patch("/api/v1/stock/matiere-nuances/82").send({ code: "NEW-CODE" });
    expect(rename.status).toBe(400);
    expect(rename.body.code).toBe("NUANCE_CODE_IMMUTABLE");
  });

  it("searches all four designations and retains unclassified rows in list responses", async () => {
    mocks.poolQuery.mockResolvedValue({ rows: [{ id: 2, code: "OLD", designation: "", densite: null, is_active: true, etat_ids: [] }] });
    const response = await request(app).get("/api/v1/stock/matiere-nuances?q=1.4404");
    expect(response.status).toBe(200);
    expect(response.body.items[0]).toMatchObject({ id: 2, code: "OLD", libelle: "OLD", designation_principale: "LEGACY" });
    const sql = String(mocks.poolQuery.mock.calls[0]?.[0]);
    for (const field of ["norme_fr", "norme_en", "norme_werkstoff", "norme_usa"]) expect(sql).toContain(`${field} ILIKE`);
  });

  it("classifies historical dotted codes in place without normalizing or replacing them", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query.includes("SELECT to_jsonb")) return { rows: [{ row: { id: 83, code: "1.4404", designation_principale: "LEGACY" } }] };
      if (query.includes("FROM public.stock_nuances n LEFT JOIN")) return { rows: [{ id: 83, code: "1.4404", norme_werkstoff: "1.4404", designation_principale: "WERKSTOFF", densite: null, etat_ids: [] }] };
      return { rows: [] };
    });
    const response = await request(app).patch("/api/v1/stock/matiere-nuances/83").send({ code: "1.4404", norme_werkstoff: "1.4404", designation_principale: "WERKSTOFF" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: 83, code: "1.4404", libelle: "1.4404", designation_principale: "WERKSTOFF" });
    const update = mocks.clientQuery.mock.calls.find(call => String(call[0]).includes("UPDATE public.stock_nuances"));
    expect(String(update?.[0])).not.toContain("code =");
  });

  it("POST /api/v1/stock/matiere-sous-etats creates a standalone sub-state", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("INSERT INTO public.stock_sous_etats")) {
        return { rows: [{ id: 41, etat_id: null, code: "REC", designation: "Recuit", informations: "Recuit sous atmosphère contrôlée.\nAttendre le refroidissement complet.", is_active: true }] };
      }
      if (query.includes("INSERT INTO public.audit_logs")) return { rows: [] };
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/stock/matiere-sous-etats")
      .set("Authorization", "Bearer fake")
      .send({
        code: "REC",
        designation: "Recuit",
        informations: "Recuit sous atmosphère contrôlée.\nAttendre le refroidissement complet.",
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 41,
      etat_id: null,
      code: "REC",
      designation: "Recuit",
      informations: "Recuit sous atmosphère contrôlée.\nAttendre le refroidissement complet.",
    });
    const insert = mocks.clientQuery.mock.calls.find((call) => String(call[0]).includes("INSERT INTO public.stock_sous_etats"));
    expect(insert?.[1]).toEqual([
      null,
      "REC",
      "Recuit",
      "Recuit sous atmosphère contrôlée.\nAttendre le refroidissement complet.",
      true,
    ]);
  });

  it("POST /api/v1/stock/matiere-sous-etats accepts a code-only standalone sub-state", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK" || query.includes("audit_logs")) return { rows: [] };
      if (query.includes("INSERT INTO public.stock_sous_etats")) return { rows: [{ id: 42, etat_id: null, code: "BRUT", designation: "", informations: null, is_active: true }] };
      return { rows: [] };
    });
    const res = await request(app).post("/api/v1/stock/matiere-sous-etats").set("Authorization", "Bearer fake").send({ code: "BRUT" });
    expect(res.status).toBe(201);
    expect(mocks.clientQuery.mock.calls.find((call) => String(call[0]).includes("INSERT INTO public.stock_sous_etats"))?.[1]).toEqual([null, "BRUT", "", null, true]);
  });

  it("reports authenticated referential capability independently from Stock roles", async () => {
    const allowed = await request(app).get("/api/v1/stock/matiere-referential-capabilities").set("Authorization", "Bearer fake");
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ read: true, write: true });
    mocks.currentRole.value = "Commercial";
    const denied = await request(app).get("/api/v1/stock/matiere-referential-capabilities").set("Authorization", "Bearer fake");
    expect(denied.body).toEqual({ read: true, write: true });
  });

  it("allows an authenticated non-Stock role while validating and reporting missing nuance updates", async () => {
    mocks.currentRole.value = "Commercial";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => String(sql) === "BEGIN" || String(sql) === "ROLLBACK" ? { rows: [] } : { rows: [] });
    const allowed = await request(app).patch("/api/v1/stock/matiere-nuances/4").set("Authorization", "Bearer fake").send({ is_active: false });
    expect(allowed.status).toBe(404);
    const invalid = await request(app).patch("/api/v1/stock/matiere-nuances/4").set("Authorization", "Bearer fake").send({});
    expect(invalid.status).toBe(400);
    const missing = await request(app).patch("/api/v1/stock/matiere-nuances/4").set("Authorization", "Bearer fake").send({ is_active: false });
    expect(missing.status).toBe(404);
  });

  it("normalizes duplicate referential edits to 409 and permits a blank sub-state designation", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("SELECT to_jsonb")) return { rows: [{ row: { id: 4, code: "OLD", designation: "Before" } }] };
      if (query.includes("UPDATE public.stock_nuances")) throw Object.assign(new Error("duplicate"), { code: "23505" });
      return { rows: [] };
    });
    const duplicate = await request(app).patch("/api/v1/stock/matiere-nuances/4").set("Authorization", "Bearer fake").send({ code: "DUP" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("DUPLICATE_REFERENTIAL_CODE");

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK" || query.includes("audit_logs")) return { rows: [] };
      if (query.includes("SELECT to_jsonb")) return { rows: [{ row: { id: 8, code: "REC", designation: "Recuit" } }] };
      if (query.includes("SELECT id::int AS id, etat_id::int")) return { rows: [{ id: 8, etat_id: null, code: "REC", designation: "", is_active: true }] };
      return { rows: [] };
    });
    const blank = await request(app).patch("/api/v1/stock/matiere-sous-etats/8").set("Authorization", "Bearer fake").send({ designation: "" });
    expect(blank.status).toBe(200);
    const update = mocks.clientQuery.mock.calls.find((call) => String(call[0]).includes("UPDATE public.stock_sous_etats"));
    expect(update?.[1]).toEqual([8, ""]);
  });

  it("does not clear an optional designation when a referential PATCH omits it", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK" || query.includes("audit_logs")) return { rows: [] };
      if (query.includes("SELECT to_jsonb")) return { rows: [{ row: { id: 9, code: "OLD", designation: "Existing" } }] };
      if (query.includes("FROM public.stock_nuances n LEFT JOIN")) return { rows: [{ id: 9, code: "NEW", designation: "Existing", densite: null, is_active: true, etat_ids: [] }] };
      return { rows: [] };
    });
    const response = await request(app).patch("/api/v1/stock/matiere-nuances/9").set("Authorization", "Bearer fake").send({ code: "NEW" });
    expect(response.status).toBe(200);
    const update = mocks.clientQuery.mock.calls.find((call) => String(call[0]).includes("UPDATE public.stock_nuances"));
    expect(String(update?.[0])).not.toContain("designation =");
    expect(update?.[1]).toEqual([9, "NEW"]);
  });

  const barBatch = '00000000-0000-4000-8000-000000001246';
  const barCount = { expectedVersion: 'a'.repeat(64), idempotencyKey: '00000000-0000-4000-8000-000000001247', reason: 'Comptage vérifié', bars: [] };
  it('exposes bar inventory with the current user confirmation capability', async () => {
    mocks.readBars.mockResolvedValue({ status:'UNCONFIRMED', bars:[] });
    const allowed = await request(app).get(`/api/v1/stock/material-bars/batches/${barBatch}`);
    expect(allowed.status).toBe(200); expect(allowed.body.canConfirm).toBe(true);
    mocks.currentRole.value = 'Employe';
    const readOnly = await request(app).get(`/api/v1/stock/material-bars/batches/${barBatch}`);
    expect(readOnly.status).toBe(200); expect(readOnly.body.canConfirm).toBe(false);
  });
  it('rejects a bar confirmation without inventory approval access', async () => {
    mocks.currentRole.value = 'Employe';
    const result = await request(app).put(`/api/v1/stock/material-bars/batches/${barBatch}`).send(barCount);
    expect(result.status).toBe(403); expect(mocks.confirmBars).not.toHaveBeenCalled();
  });
  it('validates bar lengths before any stock command', async () => {
    const result = await request(app).put(`/api/v1/stock/material-bars/batches/${barBatch}`).send({ ...barCount, bars:[{id:barBatch,lengthMm:'3 000',allocations:[]}] });
    expect(result.status).toBe(400); expect(mocks.confirmBars).not.toHaveBeenCalled();
  });
  it('passes the authenticated actor and distinguishes idempotent replay', async () => {
    mocks.confirmBars.mockResolvedValue({ inventory:{status:'CONFIRMED'}, replayed:false });
    const first = await request(app).put(`/api/v1/stock/material-bars/batches/${barBatch}`).send(barCount);
    expect(first.status).toBe(201); expect(mocks.confirmBars).toHaveBeenCalledWith(barBatch,barCount,expect.objectContaining({user_id:1}));
    mocks.confirmBars.mockResolvedValue({ inventory:{status:'CONFIRMED'}, replayed:true });
    const replay = await request(app).put(`/api/v1/stock/material-bars/batches/${barBatch}`).send(barCount);
    expect(replay.status).toBe(200);
  });
  it("GET /api/v1/stock/units returns the canonical referential behind stock read access", async () => {
    mocks.poolQuery.mockResolvedValueOnce({ rows: [{ code: "PCE", label: "Pièce" }, { code: "u", label: "Unité" }, { code: "MM", label: "Millimètre" }] });

    const allowed = await request(app).get("/api/v1/stock/units").set("Authorization", "Bearer fake");
    expect(allowed.status).toBe(200);
    expect(allowed.body.items).toEqual([{ code: "mm", label: "Millimètre" }, { code: "u", label: "Unité" }]);

    mocks.currentRole.value = "Commercial";
    const denied = await request(app).get("/api/v1/stock/units").set("Authorization", "Bearer fake");
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("STOCK_FORBIDDEN");
  });

  it("GET /api/v1/stock/positions exposes the consolidated OLD/NEW read model", async () => {
    mocks.poolQuery
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get("/api/v1/stock/positions?scope=OLD&page=1&pageSize=50&sortBy=article_code&sortDir=asc")
      .set("Authorization", "Bearer fake");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], total: 0 });
    expect(mocks.poolQuery).toHaveBeenCalledTimes(2);
  });

  it("filtre les alertes par magasin avec le droit de lecture des stocks", async () => {
    const path = "/api/v1/stock/analytics/alerts"
    const magasin_id = "7f7601ab-f93f-4dcf-aa81-141b44ffc1e6"
    const query = { kind: "OUT_OF_STOCK", magasin_id, page: 2, pageSize: 10 }
    mocks.poolQuery.mockResolvedValueOnce({ rows: [{ items: [], total: 8 }] })
    const result = await request(app).get(path).query(query)
    expect(result.status).toBe(200)
    expect(result.headers["cache-control"]).toContain("no-store")
    expect(result.body).toEqual({ ...query, items: [], total: 8 })
    expect(mocks.poolQuery.mock.calls[0][1]).toEqual([magasin_id, "OUT_OF_STOCK", 10, 10])
    expect((await request(app).get(path).query({ ...query, kind: "ALL" })).status).toBe(400)
    expect((await request(app).get(path).query({ ...query, pageSize: 999 })).status).toBe(400)
    mocks.currentRole.value = "Commercial"
    expect((await request(app).get(path).query(query)).status).toBe(403)
    expect(mocks.poolQuery).toHaveBeenCalledTimes(1)
  })

  it("GET /api/v1/stock/analytics returns analytics payload", async () => {
    mocks.poolQuery
      .mockResolvedValueOnce({ rows: [{ articles_count: 12, stock_managed_articles: 9, qty_on_hand: 120, qty_available: 100, qty_reserved: 20 }] })
      .mockResolvedValueOnce({
        rows: [{
          ruptures_count: 2,
          below_minimum_count: 3,
          at_risk_reservations_count: 1,
          quarantine_lots_count: 1,
          active_inventory_count: 1,
          discrepancies_to_review_count: 4,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ id: "mag-1", code: "MAT", name: "Matières" }] })
      .mockResolvedValueOnce({ rows: [{ article_category: "matiere", articles_count: 5, stock_managed_count: 5 }] })
      .mockResolvedValueOnce({ rows: [{ date: "2026-03-13", qty_in: 10, qty_out: 3, net_qty: 7 }] })
      .mockResolvedValueOnce({ rows: [{ article_id: "art-1", code: "MAT-001", designation: "Alu", qty_moved: 20, qty_on_hand: 15, qty_available: 12 }] });

    const res = await request(app)
      .get("/api/v1/stock/analytics")
      .set("Authorization", "Bearer fake");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      authoritative: true,
      kpis: {
        articles_count: 12,
        stock_managed_articles: 9,
        ruptures_count: 2,
        discrepancies_to_review_count: 4,
      },
      magasins: [{ code: "MAT" }],
      category_counts: [{ article_category: "matiere" }],
    });
  });

  it.each([
    { scope: "CLIENTS", plan: "PT-001", reference: null, clientId: "001", code: "ART-FAB-001-PT-001-A", clients: ["001"] },
    { scope: "CRP", plan: "260042", reference: "260042", clientId: null, code: "ART-FAB-CRP-260042-A", clients: [] },
  ])("POST /api/v1/stock/articles inherits a $scope piece and syncs the reverse link", async ({ scope, plan, reference, clientId, code, clients }) => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q.includes("SELECT client_id, crp_plan_reference, designation")) {
        return { rows: [{ client_id: clientId, crp_plan_reference: reference, designation: "Pièce stockée" }] };
      }
      if(q.includes("SELECT a.commercial_scope"))return {rows:[{commercial_scope:null,internal_reference:reference,article_category:"fabrique",client_ids:[],categories:["piece_finie_fabriquee"],tool_id:null,consumption_mode:"UNIT"}]};
      if(q.includes("SELECT client_id FROM public.clients"))return {rows:clients.map(client_id => ({client_id}))};
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM public.pieces_techniques pt") && q.includes("LEFT JOIN LATERAL")) {
        return {
          rows: [{
            piece_exists: true,
            client_code: clientId ? "CLI-001" : "CRP",
            plan_reference: plan,
            indice: "A",
            version_interne: 1,
          }],
        };
      }
      if (q.includes("FROM public.pieces_techniques WHERE id = $1::uuid LIMIT 1")) {
        return { rows: [{ ok: 1 }] };
      }
      if (q.includes("FROM public.affaire") && q.includes("type_affaire = 'projet'")) {
        return { rows: [{ ok: 1 }] };
      }
    if (q.includes("public.fn_next_issued_code_value")) return { rows: [{ v: "1" }] };
      if (q.includes("INSERT INTO public.articles")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111", updated_at: "2026-03-13T00:00:00.000Z" }] };
      }
      if (q.includes("INSERT INTO public.article_category_link")) {
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.articles_fabrique_families")) {
        return { rows: [] };
      }
      if (q.includes("UPDATE public.pieces_techniques SET article_id = $2::uuid WHERE id = $1::uuid")) {
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.articles_fabrique")) {
        return { rows: [] };
      }
      if (q.includes("SELECT updated_at::text AS updated_at FROM public.articles")) return { rows: [{ updated_at: "2026-03-13T00:00:00.000Z" }] };
      return { rows: [] };
    });

    mocks.poolQuery.mockResolvedValue({
      rows: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          root_article_id: "11111111-1111-1111-1111-111111111111",
          parent_article_id: null,
          version_number: 1,
          plan_index: 1,
          status: "VALIDE",
          projet_id: null,
          code,
          designation: "Pièce stockée",
          article_type: "PIECE_TECHNIQUE",
          article_category: "fabrique",
          article_categories: ["fabrique"],
          family_code: "PT",
          stock_managed: true,
          piece_technique_id: "22222222-2222-2222-2222-222222222222",
          piece_code: "PT-001",
          piece_designation: "Pièce stockée",
          unite: "pcs",
          lot_tracking: false,
          is_active: true,
          notes: null,
          qty_available: 0,
          qty_reserved: 0,
          qty_total: 0,
          locations_count: 0,
          updated_at: "2026-03-13T00:00:00.000Z",
          created_at: "2026-03-13T00:00:00.000Z",
        },
      ],
    });

    const res = await request(app)
      .post("/api/v1/stock/articles")
      .set("Authorization", "Bearer fake")
      .set("Idempotency-Key", "test-fabricated-article-001")
      .send({
        projet_id: null,
        // A linked CRP piece wins even if an older UI submits customer metadata.
        ...(scope === "CRP" ? { designation: "Désignation soumise", commercial_scope: "CLIENTS", client_ids: ["001"] } : {}),
        article_category: "fabrique",
        article_categories: ["fabrique"],
        family_code: "PT",
        stock_managed: true,
        piece_technique_id: "22222222-2222-2222-2222-222222222222",
        lot_tracking: false,
        is_active: true,
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ article_category: "fabrique", family_code: "PT", stock_managed: true });
    const commercial = mocks.clientQuery.mock.calls.find(([sql]) => String(sql).includes("UPDATE public.articles SET commercial_scope"));
    expect(commercial?.[1][1]).toBe(scope);
    const clientLink = mocks.clientQuery.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO public.article_client_links"));
    expect(clientLink?.[1][1]).toEqual(clients);
    const creation = mocks.clientQuery.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO public.articles ("));
    expect(creation?.[1].slice(1, 3)).toEqual([code, "Pièce stockée"]);
    if (reference) {
      const policy = mocks.clientQuery.mock.calls.find(([sql]) => String(sql).includes("internal_reference=CASE"));
      expect(policy?.[1].slice(1, 3)).toEqual([true, reference]);
    }
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("UPDATE public.pieces_techniques SET article_id = $2::uuid WHERE id = $1::uuid")
      )
    ).toBe(true);
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("FROM public.affaire") && String(call[0]).includes("type_affaire = 'projet'")
      )
    ).toBe(false);
    expect(queueCreationPdfArchive).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entityType: "stock-article",
        entityId: "11111111-1111-1111-1111-111111111111",
        documentKind: "STOCK_ARTICLE_CREATION_SNAPSHOT",
        documentVersion: 1,
        idempotencyKey: "stock-article:11111111-1111-1111-1111-111111111111:creation:v1",
        sourceRevision: "2026-03-13T00:00:00.000Z",
      })
    );
    const snapshot = vi.mocked(queueCreationPdfArchive).mock.calls[0]?.[1]?.sourceSnapshot as { type?: string; sections?: unknown[] };
    expect(snapshot).toMatchObject({ type: "INTERNAL_CREATION_SNAPSHOT" });
    expect(snapshot.sections).toHaveLength(1);
  });

  it("PATCH /api/v1/stock/articles/:id refuses to relink an existing fabricated article", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM public.articles") && q.includes("FOR UPDATE")) {
        return {
          rows: [{
            id: "11111111-1111-1111-1111-111111111111",
            code: "ART-FAB-001-PT001-A",
            designation: "Pièce fabriquée",
            article_type: "PIECE_TECHNIQUE",
            article_category: "fabrique",
            article_categories: ["fabrique"],
            root_article_id: "11111111-1111-1111-1111-111111111111",
            version_number: 1,
            plan_index: 1,
            status: "VALIDE",
            projet_id: null,
            family_code: "PT",
            piece_technique_id: "22222222-2222-2222-2222-222222222222",
            stock_managed: true,
            lot_tracking: false,
            row_version: 3,
            designation_secondary: null,
            is_sold: true,
          }],
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .patch("/api/v1/stock/articles/11111111-1111-1111-1111-111111111111")
      .set("Authorization", "Bearer fake")
      .send({
        expected_row_version: 3,
        piece_technique_id: "33333333-3333-3333-3333-333333333333",
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "FABRICATED_ARTICLE_IDENTITY_IMMUTABLE",
    });
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("UPDATE public.articles")
      )
    ).toBe(false);
  });

  it("PATCH /api/v1/stock/articles/:id preserves the fabricated code without rereading the technical piece", async () => {
    const articleId = "11111111-1111-1111-1111-111111111111";
    const pieceTechniqueId = "22222222-2222-2222-2222-222222222222";
    const immutableCode = "ART-FAB-001-170-25464-001-A";

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if(q.includes("SELECT a.commercial_scope"))return {rows:[{commercial_scope:null,internal_reference:null,article_category:"fabrique",client_ids:[],categories:["piece_finie_fabriquee"],tool_id:null,consumption_mode:"UNIT"}]};
      if (q.includes("FROM public.pieces_techniques pt") && q.includes("LEFT JOIN LATERAL")) {
        throw new Error("A normal fabricated-article PATCH must not recalculate its immutable code");
      }
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM public.articles") && q.includes("FOR UPDATE")) {
        return {
          rows: [{
            id: articleId,
            code: immutableCode,
            designation: "Pièce fabriquée",
            article_type: "PIECE_TECHNIQUE",
            article_category: "fabrique",
            article_categories: ["fabrique"],
            root_article_id: articleId,
            version_number: 1,
            plan_index: 1,
            status: "VALIDE",
            projet_id: null,
            family_code: "PT",
            piece_technique_id: pieceTechniqueId,
            stock_managed: true,
            lot_tracking: false,
            row_version: 3,
            designation_secondary: null,
            is_sold: true,
          }],
        };
      }
      if (q.includes("SELECT 1::int AS ok FROM public.pieces_techniques")) {
        return { rows: [{ ok: 1 }] };
      }
      if (q.includes("UPDATE public.articles")) {
        return { rows: [{ id: articleId }] };
      }
      return { rows: [] };
    });

    mocks.poolQuery.mockResolvedValue({
      rows: [{
        id: articleId,
        code: immutableCode,
        designation: "Pièce fabriquée",
        article_type: "PIECE_TECHNIQUE",
        article_category: "fabrique",
        article_categories: ["fabrique"],
        family_code: "PT",
        stock_managed: true,
        piece_technique_id: pieceTechniqueId,
        lot_tracking: false,
        is_active: true,
        notes: "Contrôle périodique",
        row_version: 4,
      }],
    });

    const res = await request(app)
      .patch(`/api/v1/stock/articles/${articleId}`)
      .set("Authorization", "Bearer fake")
      .send({
        expected_row_version: 3,
        notes: "Contrôle périodique",
      });

    expect(res.status).toBe(200);
    expect(res.body.code).toBe(immutableCode);
    expect(
      mocks.clientQuery.mock.calls.some((call) =>
        String(call[0]).includes("FROM public.pieces_techniques pt") &&
        String(call[0]).includes("LEFT JOIN LATERAL")
      )
    ).toBe(false);
  });

  it("PATCH /api/v1/stock/articles/:id rejects an unknown unit before UPDATE", async () => {
    const articleId = "11111111-1111-1111-1111-111111111111";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM public.articles") && q.includes("FOR UPDATE")) {
        return { rows: [{
          id: articleId, code: "ART-ACH-000001", designation: "Vis", article_type: "APPROVISIONNE",
          article_category: "achat", article_categories: ["achat_revente"], root_article_id: articleId,
          version_number: 1, plan_index: 1, status: "VALIDE", projet_id: null, family_code: "ACH",
          piece_technique_id: null, stock_managed: true, lot_tracking: false, row_version: 2,
          designation_secondary: null, is_sold: true,
        }] };
      }
      if (q.includes("FROM public.units")) return { rows: [] };
      return { rows: [] };
    });

    const res = await request(app)
      .patch(`/api/v1/stock/articles/${articleId}`)
      .set("Authorization", "Bearer fake")
      .send({ expected_row_version: 2, unite: "banane" });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "INVALID_ARTICLE_UNIT" });
    expect(mocks.clientQuery.mock.calls.some(([sql]) => String(sql).includes("UPDATE public.articles"))).toBe(false);
  });

  it("PATCH /api/v1/stock/articles/:id persists Fourniture Client fields and returns them", async () => {
    const articleId = "11111111-1111-1111-1111-111111111111";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if(q.includes("SELECT a.commercial_scope"))return {rows:[{commercial_scope:null,internal_reference:null,article_category:"achat",client_ids:[],categories:["achat_transforme"],tool_id:null,consumption_mode:"UNIT"}]};
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("FROM public.articles") && q.includes("FOR UPDATE")) {
        return {
          rows: [{
            id: articleId,
            code: "ACH-CLIENT-001",
            designation: "Brut client",
            article_type: "PURCHASED",
            article_category: "achat",
            article_categories: ["achat_transforme"],
            root_article_id: articleId,
            version_number: 1,
            plan_index: 1,
            status: "VALIDE",
            projet_id: null,
            family_code: "ACH",
            piece_technique_id: null,
            stock_managed: true,
            lot_tracking: true,
            row_version: 3,
            designation_secondary: null,
            is_sold: false,
          }],
        };
      }
      if (q.includes("UPDATE public.articles_achat SET reference_client")) return { rows: [] };
      if (q.includes("UPDATE public.articles")) return { rows: [{ id: articleId }] };
      return { rows: [] };
    });
    mocks.poolQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q.includes("FROM public.articles a") && q.includes("LEFT JOIN public.articles_achat aa")) {
        return {
          rows: [{
            id: articleId,
            root_article_id: articleId,
            parent_article_id: null,
            version_number: 1,
            plan_index: 1,
            status: "VALIDE",
            projet_id: null,
            code: "ACH-CLIENT-001",
            designation: "Brut client",
            designation_secondary: null,
            article_type: "PURCHASED",
            article_category: "achat",
            article_categories: ["achat_transforme"],
            family_code: "ACH",
            stock_managed: true,
            piece_technique_id: null,
            piece_code: null,
            piece_designation: null,
            unite: "u",
            lot_tracking: true,
            is_sold: false,
            is_active: true,
            row_version: 4,
            archived_at: null,
            archive_reason: null,
            applicable_version: null,
            notes: null,
            article_matiere: null,
            fourniture_client: { reference: "REF-CLIENT", indice: "B", numero_client: "001" },
            qty_available: 0,
            qty_reserved: 0,
            qty_total: 0,
            locations_count: 0,
            updated_at: "2026-07-31T08:00:00.000Z",
            created_at: "2026-07-30T08:00:00.000Z",
          }],
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .patch(`/api/v1/stock/articles/${articleId}`)
      .set("Authorization", "Bearer fake")
      .send({
        expected_row_version: 3,
        fourniture_client: { reference: "REF-CLIENT", indice: "B", numero_client: "001" },
      });

    expect(res.status).toBe(200);
    expect(res.body.fourniture_client).toEqual({ reference: "REF-CLIENT", indice: "B", numero_client: "001" });
    const update = mocks.clientQuery.mock.calls.find((call) =>
      String(call[0]).includes("UPDATE public.articles_achat SET reference_client")
    );
    expect(update?.[1]).toEqual([articleId, "REF-CLIENT", "B", "001"]);
  });

  it("POST /api/v1/stock/articles persists article_matiere payload", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if(q.includes("SELECT a.commercial_scope"))return {rows:[{commercial_scope:null,internal_reference:null,article_category:"matiere",client_ids:[],categories:["matiere_premiere"],tool_id:null,consumption_mode:"UNIT"}]};
      // A non-cut material is managed in the canonical unit `u`; creation
      // intentionally validates that unit against the stock referential.
      if (q.includes("SELECT id::text AS id FROM public.units")) return { rows: [{ id: "3020" }] };
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [] };
    if (q.includes("public.fn_next_issued_code_value")) return { rows: [{ v: "1" }] };
      if (q.includes("INSERT INTO public.articles (") || q.includes("INSERT INTO public.articles\n")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111", updated_at: "2026-03-13T00:00:00.000Z" }] };
      }
      if (q.includes("INSERT INTO public.article_category_link")) {
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.articles_matiere_families")) {
        return { rows: [] };
      }
      if (q.includes("INSERT INTO public.articles_matiere")) {
        return { rows: [] };
      }
      // #164 — La référence matière est DÉRIVÉE par le serveur : il relit
      // lui-même les codes du référentiel, le navigateur n'envoie que des ids.
      if (q.includes("FROM public.stock_nuances")) return { rows: [{ code: "ALU" }] };
      if (q.includes("FROM public.stock_etats")) return { rows: [{ code: "ETAT" }] };
      if (q.includes("FROM public.stock_sous_etats")) return { rows: [] };
      if (q.includes("SELECT updated_at::text AS updated_at FROM public.articles")) return { rows: [{ updated_at: "2026-03-13T00:00:00.000Z" }] };
      return { rows: [] };
    });

    mocks.poolQuery.mockResolvedValue({
      rows: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          root_article_id: "11111111-1111-1111-1111-111111111111",
          parent_article_id: null,
          version_number: 1,
          plan_index: 1,
          status: "VALIDE",
          projet_id: null,
          code: "MP-PL-ALU-ETAT-50x10x1000",
          designation: "Alu plat",
          article_type: "PURCHASED",
          article_category: "matiere",
          article_categories: ["matiere_premiere"],
          family_code: "PLAT",
          stock_managed: true,
          piece_technique_id: null,
          piece_code: null,
          piece_designation: null,
          unite: null,
          lot_tracking: false,
          is_active: true,
          notes: null,
          article_matiere: {
            nuance_id: 1,
            etat_id: 2,
            sous_etat_id: null,
            barre_a_decouper: false,
            longueur_mm: 1000,
            longueur_unitaire_mm: null,
            largeur_mm: 50,
            hauteur_mm: null,
            epaisseur_mm: 10,
            diametre_mm: null,
            largeur_plat_mm: null,
          },
          qty_available: 0,
          qty_reserved: 0,
          qty_total: 0,
          locations_count: 0,
          updated_at: "2026-03-13T00:00:00.000Z",
          created_at: "2026-03-13T00:00:00.000Z",
        },
      ],
    });

    const res = await request(app)
      .post("/api/v1/stock/articles")
      .set("Authorization", "Bearer fake")
      .set("Idempotency-Key", "test-material-article-001")
      .send({
        designation: "Alu plat",
        traceability: {certificate_reference:"MAT-164",heat_number:"C-164"},
        article_category: "matiere",
        article_categories: ["matiere_premiere"],
        family_code: "PLAT",
        stock_managed: true,
        lot_tracking: false,
        is_active: true,
        article_matiere: {
          nuance_id: 1,
          etat_id: 2,
          sous_etat_id: null,
          barre_a_decouper: false,
          longueur_mm: 1000,
          longueur_unitaire_mm: null,
          largeur_mm: 50,
          epaisseur_mm: 10,
        },
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ article_category: "matiere", family_code: "PLAT" });
    expect(res.body.article_matiere).toMatchObject({ nuance_id: 1, etat_id: 2, longueur_mm: 1000 });
    expect(
      mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO public.articles_matiere"))
    ).toBe(true);

    // #164 — Le code enregistré est DÉRIVÉ de la configuration matière, pas
    // séquencé : aucun `ART-<FAMILLE>-<SEQ6>` n'est alloué pour une matière.
    const insertArticle = mocks.clientQuery.mock.calls.find((call) =>
      String(call[0]).includes("INSERT INTO public.articles (")
    );
    expect(insertArticle).toBeDefined();
    const insertedCode = (insertArticle?.[1] as unknown[])?.[1];
    expect(insertedCode).toBe("MP-PL-ALU-ETAT-50x10x1000");
    expect(
      mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("public.fn_next_issued_code_value"))
    ).toBe(false);
  });

  it("GET /api/v1/stock/articles/:id exposes validated, unreceived supplier orders for a material", async () => {
    mocks.poolQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q.includes("FROM public.articles a") && q.includes("LEFT JOIN public.articles_matiere")) {
        return {
          rows: [{
            id: "11111111-1111-1111-1111-111111111111",
            root_article_id: "11111111-1111-1111-1111-111111111111",
            parent_article_id: null,
            version_number: 1,
            plan_index: 1,
            status: "VALIDE",
            projet_id: null,
            code: "MP-PL-ALU-ETAT-50x10x1000",
            designation: "Alu plat",
            designation_secondary: null,
            article_type: "PURCHASED",
            article_category: "matiere",
            article_categories: ["matiere_premiere"],
            family_code: "PLAT",
            stock_managed: true,
            piece_technique_id: null,
            piece_code: null,
            piece_designation: null,
            unite: "kg",
            lot_tracking: true,
            is_sold: false,
            is_active: true,
            row_version: 1,
            archived_at: null,
            archive_reason: null,
            applicable_version: null,
            notes: null,
            article_matiere: { nuance_id: 1 },
            qty_available: 0,
            qty_reserved: 0,
            qty_total: 0,
            locations_count: 0,
            updated_at: "2026-07-31T08:00:00.000Z",
            created_at: "2026-07-30T08:00:00.000Z",
          }],
        };
      }
      if (q.includes("FROM public.commande_fournisseur_ligne cfl")) {
        return {
          rows: [{
            order_id: "22222222-2222-2222-2222-222222222222",
            order_code: "BCF-2026-0042",
            order_status: "PARTIELLEMENT_RECUE",
            supplier_id: "33333333-3333-3333-3333-333333333333",
            supplier_code: "FOU-001",
            supplier_name: "Métaux SA",
            line_id: "44444444-4444-4444-4444-444444444444",
            line_position: 2,
            ordered_quantity: "100",
            received_quantity: "40",
            remaining_quantity: "60",
            unit: "kg",
            need_date: "2026-08-15",
            promised_date: "2026-08-10",
            lead_time_days: 10,
            of_allocations: [{ of_id: 42, of_number: "OF-2026-0042", allocated_quantity: 60 }],
          }],
        };
      }
      if (q.includes("FROM public.article_procurement_profile")) return { rows: [] };
      if (q.includes("FROM public.fournisseur_catalogue")) return { rows: [] };
      if (q.includes("SELECT 1::int AS ok FROM public.articles")) return { rows: [{ ok: 1 }] };
      if (q.includes("FROM public.article_documents")) return { rows: [] };
      return { rows: [] };
    });

    const res = await request(app)
      .get("/api/v1/stock/articles/11111111-1111-1111-1111-111111111111")
      .set("Authorization", "Bearer fake");

    expect(res.status).toBe(200);
    expect(res.body.open_supplier_orders).toEqual([
      expect.objectContaining({
        order_code: "BCF-2026-0042",
        order_status: "PARTIELLEMENT_RECUE",
        ordered_quantity: 100,
        received_quantity: 40,
        remaining_quantity: 60,
        promised_date: "2026-08-10",
        of_allocations: [{ of_id: 42, of_number: "OF-2026-0042", allocated_quantity: 60 }],
      }),
    ]);
    const openOrdersQuery = mocks.poolQuery.mock.calls.find((call) =>
      String(call[0]).includes("FROM public.commande_fournisseur_ligne cfl")
    );
    expect(String(openOrdersQuery?.[0])).toContain(
      "cf.statut IN ('APPROUVEE', 'ENVOYEE', 'ACCUSE_RECU', 'PARTIELLEMENT_RECUE')"
    );
    expect(String(openOrdersQuery?.[0])).toContain("remaining_quantity");
  });

  it("POST /api/v1/stock/movements rejects missing lot for lot-tracked article", async () => {
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("SELECT nextval('public.stock_movement_no_seq')::text AS n")) {
        return { rows: [{ n: "1" }] };
      }
      if (q.includes("SELECT stock_managed, lot_tracking FROM public.articles")) {
        return { rows: [{ stock_managed: true, lot_tracking: true }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post("/api/v1/stock/movements")
      .set("Authorization", "Bearer fake")
      .set("Idempotency-Key", "test-lot-required-movement-001")
      .send({
        movement_type: "OUT",
        lines: [
          {
            article_id: "11111111-1111-1111-1111-111111111111",
            qty: 5,
            src_magasin_id: "33333333-3333-3333-3333-333333333333",
            src_emplacement_id: 1,
          },
        ],
      });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "LOT_REQUIRED" });
  });
});
