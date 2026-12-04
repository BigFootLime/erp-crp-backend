import express, { type ErrorRequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companyContextForRequest } from "../module/entreprises/runtime/company-runtime.middleware";
import planning from "../module/planning/routes/planning-central.routes";

const readPark = vi.hoisted(() => vi.fn());
vi.mock("../module/planning/services/planning-machine-signals", () => ({ readPlanningMachineSignals: readPark }));
vi.mock("../module/entreprises/runtime/company-runtime.middleware", async importOriginal => ({
  ...await importOriginal<typeof import("../module/entreprises/runtime/company-runtime.middleware")>(),
  companyContextForRequest: vi.fn(),
}));

const url = "/planning/v2/machine-signals";
const company = "4fced0e5-e850-47db-8f25-d1a5b250e048";

function app(role?: string) {
  const server = express();
  server.use((req, _res, next) => {
    if (role) req.user = { id: 8, username: "test", email: "test@example.test", role };
    next();
  });
  server.use("/planning/v2", planning);
  server.use(((error, _req, res, _next) => {
    res.status(error.status ?? 500).json({ code: error.code });
  }) as ErrorRequestHandler);
  return server;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("planning machine signals route", () => {
  it.each([[undefined, 401], ["Stock", 403]] as const)(
    "refuses access for %s without contacting the relay", async (role, status) => {
      vi.stubEnv("CERP_CPULSE_ENABLED", "true");
      expect((await request(app(role)).get(url)).status).toBe(status);
      expect(readPark).not.toHaveBeenCalled();
    },
  );

  it("does not contact the relay when disabled or without a verified company", async () => {
    vi.stubEnv("CERP_CPULSE_ENABLED", "false");
    const client = request(app("Planification"));
    expect((await client.get(url)).body).toEqual({status: "disabled", signals: []});
    vi.stubEnv("CERP_CPULSE_ENABLED", "true");
    const response = await client.get(url).set("Authorization", "Bearer fixture")
      .set("X-CERP-Company", company).set("X-CERP-Database", "cerp_prod");
    expect(response.body).toEqual({status: "denied", signals: []});
    expect(readPark).not.toHaveBeenCalled();
  });

  it("sends the verified scope, ignoring raw company and environment hints", async () => {
    vi.stubEnv("CERP_CPULSE_ENABLED", "true");
    vi.mocked(companyContextForRequest).mockReturnValue(
      {company_id: company, environment: "cerp_test"} as ReturnType<typeof companyContextForRequest>,
    );
    readPark.mockResolvedValue({status: "ready", signals: []});
    const response = await request(app("Planification")).get(url)
      .set("Authorization", "Bearer fixture").set("X-CERP-Database", "cerp_prod").set("X-CERP-Company", "ignored");
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({status: "ready", signals: []});
    expect(readPark).toHaveBeenCalledWith(
      {company, database: "cerp_test", authorization: "Bearer fixture"}, expect.any(AbortSignal),
    );
  });
});
