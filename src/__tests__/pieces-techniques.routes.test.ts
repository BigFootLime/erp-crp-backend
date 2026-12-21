import request from "supertest";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

const mocks = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  clientQuery: vi.fn(),
  clientRelease: vi.fn(),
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

vi.mock("../module/access-control/middlewares/module-access-gate", () => ({
  moduleAccessGate: (_req: unknown, _res: unknown, next: () => void) => next(),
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
      res.status(403).json({ error: "Acces interdit" });
    },
}));

import app from "../config/app";
import * as piecePermissions from "../module/pieces-techniques/pieces-techniques.permissions";
import { withRealtimeOutboxDbMock } from "./helpers/realtime-outbox-db-mock";

beforeEach(() => {
  mocks.poolQuery.mockReset();
  mocks.poolConnect.mockReset();
  mocks.clientQuery.mockReset();
  mocks.clientRelease.mockReset();

  mocks.poolQuery.mockResolvedValue({ rows: [] });
  mocks.clientQuery.mockResolvedValue({ rows: [] });

  mocks.poolConnect.mockResolvedValue({
    query: withRealtimeOutboxDbMock(mocks.clientQuery),
    release: mocks.clientRelease,
  });
});

describe("/api/v1/pieces-techniques", () => {
  it("reserves prepare-edit for writers and rejects revision choices in its payload",async()=>{
    const url="/api/v1/pieces-techniques/11111111-1111-4111-8111-111111111111/prepare-edit";
    expect((await request(app).post(url).set("x-test-role","Secretaire").send({})).status).toBe(403);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
    expect((await request(app).post(url).set("x-test-role","Directeur").send({indice:"B"})).status).toBe(400);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
    expect((await request(app).post(url).set("x-test-role","Directeur").send({})).status).toBe(404);
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("keeps archive behind its dedicated permission",async()=>{
    expect((await request(app).post("/api/v1/pieces-techniques/11111111-1111-4111-8111-111111111111/archive").set("x-test-role","Responsable Programmation").send({})).status).toBe(403);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it.each([
    "Employee | Method",
    "Employee | Responsable Programmation",
  ])("lets an authorized multi-role marker reach technical-version approval (%s)", async (role) => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";

    const res = await request(app)
      .patch(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/status`)
      .set("x-test-role", role)
      .send({ next_statut: "APPLICABLE" });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps technical-version approval closed to an unprivileged operator", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";

    const res = await request(app)
      .patch(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/status`)
      .set("x-test-role", "Employee | Opérateur atelier")
      .send({ next_statut: "APPLICABLE" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PIECE_VERSION_APPROVAL_FORBIDDEN" });
  });

  it("never activates a piece for an approver without write permission", async () => {
    const permissions = vi.spyOn(piecePermissions, "describePieceTechniquePermissions").mockReturnValue({
      can_write:false, can_validate:true, can_delete:false, can_manage_document_policy:false,
    });
    try {
      const url = "/api/v1/pieces-techniques/11111111-1111-4111-8111-111111111111/versions/22222222-2222-4222-8222-222222222222/finalize";
      const result = await request(app).post(url).send({
        expected_updated_at: "2026-12-21 11:00:00+00", expected_applicable_version_id: null,
      });
      expect(result.status).toBe(403);
      expect(result.body.code).toBe("PIECE_WRITE_FORBIDDEN");
      expect(mocks.poolConnect).not.toHaveBeenCalled();
    } finally { permissions.mockRestore(); }
  });

  it("checks both permissions and the expected version before starting finalization", async () => {
    const url = "/api/v1/pieces-techniques/11111111-1111-4111-8111-111111111111/versions/22222222-2222-4222-8222-222222222222/finalize";
    const body = { expected_updated_at: "2026-12-21 11:00:00+00", expected_applicable_version_id: null };
    const operator = await request(app).post(url).set("x-test-role","Employee | Opérateur atelier").send(body);
    expect(operator.status).toBe(403);
    expect(operator.body.code).toBe("PIECE_VERSION_APPROVAL_FORBIDDEN");
    const programmer = await request(app).post(url).set("x-test-role","Responsable Programmation").send(body);
    expect(programmer.status).toBe(403);
    expect(programmer.body.code).toBe("METHODES_CAPABILITY_REQUIRED");
    expect((await request(app).post(url).send({ expected_updated_at: body.expected_updated_at })).status).toBe(400);
    expect((await request(app).post(url).send({ ...body, skip_review: true })).status).toBe(400);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
    expect((await request(app).post(url).send(body)).status).toBe(404);
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
  });

  it("keeps guided version publication closed to an unprivileged operator", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/publish`)
      .set("x-test-role", "Employee | Opérateur atelier")
      .send({});

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PIECE_VERSION_APPROVAL_FORBIDDEN" });
  });

  it("accepts an already applicable version without a second state change", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("FROM public.piece_technique_versions") && query.includes("FOR UPDATE")) {
        return { rows: [{ id: versionId, piece_technique_id: pieceId, statut: "APPLICABLE", updated_at: "2026-08-01T10:00:00.000Z" }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/publish`)
      .send({ expected_updated_at: "2026-08-01T10:00:00.000Z" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: versionId, statut: "APPLICABLE" });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET statut = 'EN_VALIDATION'"))).toBe(false);
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET statut = 'OBSOLETE'"))).toBe(false);
  });

  it("updates date_effet on an applicable version so OF generation can resume", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("FROM public.piece_technique_versions") && query.includes("FOR UPDATE")) {
        return { rows: [{ id: versionId, piece_technique_id: pieceId, statut: "APPLICABLE", updated_at: "2026-08-01T10:00:00.000Z", date_effet: "2026-09-01" }] };
      }
      if (query.includes("SET date_effet = $2::date")) {
        return { rows: [{ id: versionId, piece_technique_id: pieceId, statut: "APPLICABLE", date_effet: "2026-08-01" }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/publish`)
      .send({ date_effet: "2026-08-01" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ statut: "APPLICABLE", date_effet: "2026-08-01" });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET date_effet = $2::date"))).toBe(true);
  });

  it("freezes document requirements before guided publication makes the version immutable", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    const currentVersion = {
      id: versionId,
      piece_technique_id: pieceId,
      indice: "A",
      statut: "EN_VALIDATION",
      updated_at: "2026-08-01T10:00:00.000Z",
      date_effet: null,
    };

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("indice_externe_original") && query.includes("FOR UPDATE")) {
        return { rows: [currentVersion] };
      }
      if (query.includes("to_regclass('public.piece_document_types')")) return { rows: [{ ready: true }] };
      if (query.includes("FROM public.pieces_techniques p")) {
        return {
          rows: [{
            piece_technique_id: pieceId,
            code_piece: "PT-001",
            designation: "Pièce test",
            client_id: null,
            client_name: null,
            piece_critique: false,
            piece_critique_motif: null,
            document_policy: "NONE",
            selected: [],
            current_version_id: versionId,
            current_version_indice: "A",
            current_version_statut: "EN_VALIDATION",
            frozen_at: null,
            frozen_policy: null,
          }],
        };
      }
      if (query.includes("FROM public.pieces_techniques_documents")) return { rows: [] };
      if (query.includes("FROM public.piece_document_types")) return { rows: [] };
      if (query.includes("SELECT document_requirements_frozen_at::text AS frozen_at")) {
        return { rows: [{ frozen_at: null }] };
      }
      if (query.includes("statut = 'APPLICABLE',") && query.includes("RETURNING")) {
        return { rows: [{ ...currentVersion, statut: "APPLICABLE", is_current: true }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/publish`)
      .send({ expected_updated_at: currentVersion.updated_at });

    expect(res.status).toBe(200);
    const queries = mocks.clientQuery.mock.calls.map((call) => String(call[0]));
    const freezeIndex = queries.findIndex((query) => query.includes("SET document_requirements_frozen_at = now()"));
    const demoteIndex = queries.findIndex((query) => query.includes("SET statut = 'OBSOLETE'"));
    const promoteIndex = queries.findIndex((query) => query.includes("statut = 'APPLICABLE',") && query.includes("RETURNING"));
    expect(freezeIndex).toBeGreaterThan(-1);
    expect(demoteIndex).toBeGreaterThan(freezeIndex);
    expect(promoteIndex).toBeGreaterThan(demoteIndex);
  });

  it("freezes document requirements before the legacy status endpoint promotes a version", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    const currentVersion = {
      id: versionId,
      piece_technique_id: pieceId,
      indice: "A",
      statut: "EN_VALIDATION",
      updated_at: "2026-08-01T10:00:00.000Z",
      date_effet: null,
    };
    mocks.poolQuery.mockResolvedValue({ rows: [currentVersion] });
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("indice_externe_original") && query.includes("FOR UPDATE")) {
        return { rows: [currentVersion] };
      }
      if (query.includes("to_regclass('public.piece_document_types')")) return { rows: [{ ready: true }] };
      if (query.includes("FROM public.pieces_techniques p")) {
        return {
          rows: [{
            piece_technique_id: pieceId,
            code_piece: "PT-001",
            designation: "Pièce test",
            client_id: null,
            client_name: null,
            piece_critique: false,
            piece_critique_motif: null,
            document_policy: "NONE",
            selected: [],
            current_version_id: versionId,
            current_version_indice: "A",
            current_version_statut: "EN_VALIDATION",
            frozen_at: null,
            frozen_policy: null,
          }],
        };
      }
      if (query.includes("FROM public.pieces_techniques_documents")) return { rows: [] };
      if (query.includes("FROM public.piece_document_types")) return { rows: [] };
      if (query.includes("SELECT document_requirements_frozen_at::text AS frozen_at")) {
        return { rows: [{ frozen_at: null }] };
      }
      if (query.includes("statut = $2") && query.includes("RETURNING")) {
        return { rows: [{ ...currentVersion, statut: "APPLICABLE", is_current: true }] };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .patch(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/status`)
      .send({ next_statut: "APPLICABLE", expected_updated_at: currentVersion.updated_at });

    expect(res.status).toBe(200);
    const queries = mocks.clientQuery.mock.calls.map((call) => String(call[0]));
    const freezeIndex = queries.findIndex((query) => query.includes("SET document_requirements_frozen_at = now()"));
    const demoteIndex = queries.findIndex((query) => query.includes("SET statut = 'OBSOLETE'"));
    const promoteIndex = queries.findIndex((query) => query.includes("statut = $2") && query.includes("RETURNING"));
    expect(freezeIndex).toBeGreaterThan(-1);
    expect(demoteIndex).toBeGreaterThan(freezeIndex);
    expect(promoteIndex).toBeGreaterThan(demoteIndex);
  });

  it("refuses a future effective date before it can replace the current applicable version", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("FROM public.piece_technique_versions") && query.includes("FOR UPDATE")) {
        return { rows: [{ id: versionId, piece_technique_id: pieceId, statut: "EN_VALIDATION", updated_at: "2026-08-01T10:00:00.000Z", date_effet: "2099-01-01" }] };
      }
      if (query.includes("$1::date > CURRENT_DATE")) return { rows: [{ is_future: true }] };
      return { rows: [] };
    });

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/publish`)
      .send({});

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: "VERSION_EFFECTIVE_DATE_FUTURE", details: { date_effet: "2099-01-01" } });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET statut = 'OBSOLETE'"))).toBe(false);
  });

  it("applies the same future-date guard to the legacy status endpoint", async () => {
    const pieceId = "11111111-1111-4111-8111-111111111111";
    const versionId = "22222222-2222-4222-8222-222222222222";
    mocks.poolQuery.mockResolvedValue({
      rows: [{ statut: "EN_VALIDATION", updated_at: "2026-08-01T10:00:00.000Z", date_effet: "2099-01-01" }],
    });
    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") return { rows: [] };
      if (query.includes("piece_technique_versions")) {
        return { rows: [{ statut: "EN_VALIDATION", updated_at: "2026-08-01T10:00:00.000Z", date_effet: "2099-01-01" }] };
      }
      if (query.includes("$1::date > CURRENT_DATE")) return { rows: [{ is_future: true }] };
      return { rows: [] };
    });

    const res = await request(app)
      .patch(`/api/v1/pieces-techniques/${pieceId}/versions/${versionId}/status`)
      .send({ next_statut: "APPLICABLE" });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: "VERSION_EFFECTIVE_DATE_FUTURE" });
    expect(mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("SET statut = 'OBSOLETE'"))).toBe(false);
  });

  it("refuse la création autonome depuis la route de sous-pièce ou le rattachement depuis la route autonome", async () => {
    const normalPiece = { commercial_scope: "CRP", indice_externe: "A", name_piece: "Essai", designation: "Essai" };
    await request(app).post("/api/v1/pieces-techniques/sous-pieces").send(normalPiece).expect(400);
    const attachedPiece = { ...normalPiece, sub_piece: {
      parent_piece_id: "11111111-1111-4111-8111-111111111111", same_reference: false,
      rang: 3, repere: 10, quantite: 1,
    } };
    await request(app).post("/api/v1/pieces-techniques").send(attachedPiece).expect(400);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it("rejects a manufactured child relation that would create a fabrication cycle", async () => {
    const parentId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";

    mocks.clientQuery.mockImplementation(async (sql: unknown) => {
      const q = String(sql);
      if (q === "BEGIN" || q === "ROLLBACK") return { rows: [] };
      if (q.includes("SELECT 1::int AS ok FROM pieces_techniques")) return { rows: [{ ok: 1 }] };
      if (q.includes("SELECT v.id AS resolved_version_id")) return { rows: [{ bom_version_id: null, resolved_version_id: null }] };
      if (q.includes("WITH RECURSIVE descendants")) return { rows: [{ found: 1 }] };
      return { rows: [] };
    });

    const res = await request(app)
      .post(`/api/v1/pieces-techniques/${parentId}/nomenclature`)
      .send({ child_piece_id: childId, quantite: 1, rang: 17 });

    expect(res.status).toBe(409);
    expect(mocks.clientQuery).toHaveBeenCalledWith("ROLLBACK");
    expect(
      mocks.clientQuery.mock.calls.some((call) => String(call[0]).includes("INSERT INTO pieces_techniques_nomenclature"))
    ).toBe(false);
  });
});
