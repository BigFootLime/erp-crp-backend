import request from "supertest"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { EventEmitter } from "events"
import type { Request } from "express"

vi.mock("../shared/realtime/realtime-outbox.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../shared/realtime/realtime-outbox.service")>(),
  enqueueAuditNew: vi.fn().mockResolvedValue("audit-outbox-event"),
  enqueueEntityChanged: vi.fn().mockResolvedValue("entity-outbox-event"),
}))
import jwt from "jsonwebtoken"

const mocks = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  clientQuery: vi.fn(),
  clientRelease: vi.fn(),
}))

vi.mock("pg", () => {
  const emitter = new EventEmitter()

  const pool = {
    on: emitter.on.bind(emitter),
    query: mocks.poolQuery,
    connect: mocks.poolConnect,
  }

  mocks.poolConnect.mockResolvedValue({
    query: mocks.clientQuery,
    release: mocks.clientRelease,
  })

  return {
    Pool: vi.fn(() => pool),
    __emitter__: emitter,
  }
})

vi.mock("../utils/checkNetworkDrive", () => ({
  checkNetworkDrive: vi.fn(() => Promise.resolve()),
}))

vi.mock("../module/auth/middlewares/auth.middleware", () => ({
  authenticateToken: (req: Request, _res: unknown, next: () => void) => {
    req.user = { id: 1, username: "test-admin", email: "admin@example.test", role: "administrateur" };
    if (req.headers["x-fixture-terminal"] === "1") req.terminal = { kind: "RECEPTION" } as Request["terminal"];
    next();
  },
  authorizeRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// Le gate d'accès module (#326) est monté globalement dans v1.routes.ts. Ce fichier
// ne teste pas le filtrage par module : on le neutralise pour qu'il ne consomme pas
// une réponse de `pool.query` destinée à la route sous test.
vi.mock("../module/access-control/middlewares/module-access-gate", () => ({
  moduleAccessGate: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from "../config/app"

beforeEach(() => {
  mocks.poolQuery.mockReset()
  mocks.poolConnect.mockReset()
  mocks.clientQuery.mockReset()
  mocks.clientRelease.mockReset()

  mocks.poolQuery.mockResolvedValue({ rows: [] })
  mocks.clientQuery.mockResolvedValue({ rows: [] })

  mocks.poolConnect.mockResolvedValue({
    query: mocks.clientQuery,
    release: mocks.clientRelease,
  })
})

function makeToken() {
  process.env.JWT_SECRET = "test-secret"
  return jwt.sign({ id: 1, username: "test", email: "test@example.com", role: "admin" }, process.env.JWT_SECRET, {
    expiresIn: "1h",
  })
}

describe("/api/v1/receptions", () => {
  it("POST operator-control refuses a specialized terminal before database access", async () => {
    const response = await request(app)
      .post("/api/v1/receptions/11111111-1111-4111-8111-111111111111/lines/22222222-2222-4222-8222-222222222222/operator-control")
      .set("Authorization", `Bearer ${makeToken()}`)
      .set("x-fixture-terminal", "1")
      .send({});
    expect(response.status).toBe(403);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it("POST operator-control returns a validation error if a measurement was not confirmed", async () => {
    mocks.poolQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ is_superadmin: true }] });
    const response = await request(app)
      .post("/api/v1/receptions/11111111-1111-4111-8111-111111111111/lines/22222222-2222-4222-8222-222222222222/operator-control")
      .set("Authorization", `Bearer ${makeToken()}`)
      .send({
        idempotencyKey: "33333333-3333-4333-8333-333333333333",
        expectedVersion: 1,
        kind: "MP",
        verdict: "CONFORME",
        measurements: [{ label: "Longueur", valueMm: 3020, confirmed: false }],
      });
    expect(response.status).toBe(422);
    expect(mocks.poolConnect).not.toHaveBeenCalled();
  });

  it("GET /api/v1/receptions returns {items,total} and applies filters", async () => {
    const token = makeToken()

    mocks.poolQuery
      .mockResolvedValueOnce({ rows: [] }) // Révision des droits indisponible, lecture hors cache
      .mockResolvedValueOnce({ rows: [{ is_superadmin: true }] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "11111111-1111-1111-1111-111111111111",
            reception_no: "RF-00000001",
            fournisseur_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            fournisseur_code: "F-01",
            fournisseur_nom: "ACME",
            status: "OPEN",
            reception_date: "2026-02-25",
            supplier_reference: "BL-9",
            lines_count: 2,
            pending_lines_count: 1,
            blocked_lines_count: 0,
            updated_at: "2026-02-25T10:00:00.000Z",
          },
        ],
      })

    const res = await request(app)
      .get("/api/v1/receptions")
      .set("Authorization", `Bearer ${token}`)
      .query({
        q: "RF-",
        status: "OPEN",
        page: "2",
        pageSize: "5",
        sortBy: "reception_no",
        sortDir: "asc",
      })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      total: 1,
      items: [{ reception_no: "RF-00000001", fournisseur_code: "F-01", lines_count: 2 }],
    })
    expect(typeof res.body.items[0].lines_count).toBe("number")

    expect(mocks.poolQuery).toHaveBeenCalledTimes(4)
    const [epochCall, profileCall, countCall, dataCall] = mocks.poolQuery.mock.calls
    expect(String(epochCall[0])).toContain("public.realtime_authorization_epoch")
    expect(String(profileCall[0])).toContain("FROM public.users u")
    expect(profileCall[1]).toEqual([1])

    expect(String(countCall[0])).toContain("FROM public.receptions_fournisseurs")
    expect(countCall[1]).toEqual(["%RF-%", "OPEN"])

    expect(String(dataCall[0])).toContain("ORDER BY r.reception_no ASC")
    expect(dataCall[1]).toEqual(["%RF-%", "OPEN", 5, 5])
  })

  it("POST /api/v1/receptions creates a reception with reception_no", async () => {
    const token = makeToken()

    mocks.clientQuery
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [{ n: "1" }] }) // nextval reception_fournisseur_no_seq
      .mockResolvedValueOnce({
        rows: [
          {
            id: "11111111-1111-1111-1111-111111111111",
            reception_no: "RF-00000001",
            fournisseur_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            status: "OPEN",
            reception_date: "2026-02-25",
            supplier_reference: "BL-9",
            commentaire: null,
            created_at: "2026-02-25T10:00:00.000Z",
            updated_at: "2026-02-25T10:00:00.000Z",
            created_by: 1,
            updated_by: 1,
          },
        ],
      }) // insert reception
      .mockResolvedValueOnce({ rows: [{ id: "1", created_at: "2026-02-25T10:00:00.000Z" }] }) // audit log
      .mockResolvedValueOnce({ rows: [] }) // COMMIT

    const res = await request(app)
      .post("/api/v1/receptions")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fournisseur_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        reception_date: "2026-02-25",
        supplier_reference: "BL-9",
      })

    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      id: "11111111-1111-1111-1111-111111111111",
      reception_no: "RF-00000001",
      fournisseur_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      status: "OPEN",
    })

    const insertCall = mocks.clientQuery.mock.calls.find((c) => String(c[0]).includes("INSERT INTO public.receptions_fournisseurs"))
    expect(insertCall).toBeTruthy()
  })
})
