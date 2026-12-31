import express, { type RequestHandler, type ErrorRequestHandler } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ update: vi.fn(async () => ({ name: "Essai" })) }));
vi.mock("../module/auth/middlewares/auth.middleware", async importOriginal => ({
  ...await importOriginal<typeof import("../module/auth/middlewares/auth.middleware")>(),
  authenticateToken: ((req, res, next) => {
    const role = req.get("x-test-role");
    if (!role) return res.sendStatus(401);
    req.user = { id: 1, role } as Express.Request["user"];
    req.accountModuleAccess = { userId:1, moduleKey:"stock", granted:req.get("x-test-grant") === "yes", elevated:false };
    next();
  }) as RequestHandler,
}));
vi.mock("../module/stock/services/stock.service", async importOriginal => ({
  ...await importOriginal<typeof import("../module/stock/services/stock.service")>(),
  getStockMagasinsKpisSVC: async () => ({ magasins_total:3 }),
  updateStockMagasinSVC: actions.update,
}));

import stockRoutes from "../module/stock/routes/stock.routes";
const app = express();
app.use(express.json(), stockRoutes);
app.use(((err, _req, res, _next) => {
  res.status(err.code === "STOCK_FORBIDDEN" ? 403 : 500).json({ code:err.code });
}) as ErrorRequestHandler);

describe("Droits affichés sur les magasins et contrôle sur la route d’écriture", () => {
  it.each([
    {role:"Atelier", grant:"no", manage:false},
    {role:"Magasin", grant:"no", manage:true},
    {role:"Atelier", grant:"yes", manage:true},
    {role:"Qualité", grant:"no", manage:false},
  ])("$role / accès au module $grant", async ({role, grant, manage}) => {
    actions.update.mockClear();
    const headers = { "x-test-role":role, "x-test-grant":grant };
    const read = await request(app).get("/magasins/kpis").set(headers).expect(200);
    expect(read.body).toEqual({ magasins_total:3, can_manage:manage });
    expect(read.headers["cache-control"]).toContain("no-store");
    await request(app).patch("/magasins/1509bf3d-e3d0-41f0-8262-b123c088ab49").set(headers)
      .send({ name:"Essai",expected_updated_at:"2026-10-12 08:04:59.436265+00" }).expect(manage ? 200 : 403);
    expect(actions.update).toHaveBeenCalledTimes(manage ? 1 : 0);
  });
  it("applique les droits de lecture sur les indicateurs", async () => {
    await request(app).get("/magasins/kpis").set("x-test-role","extérieur").expect(403);
  });
});
