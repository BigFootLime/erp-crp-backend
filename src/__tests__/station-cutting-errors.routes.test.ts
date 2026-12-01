import express from "express";
import { DatabaseError } from "pg";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middlewares/errorHandler";
import { requestIdMiddleware } from "../middlewares/requestId";
import { executeCutting } from "../module/production/controllers/station-cutting.controller";
import { setLogSinkForTests } from "../shared/observability/logger";
import { HttpError } from "../utils/httpError";

const { executeStationCutting } = vi.hoisted(() => ({ executeStationCutting: vi.fn() }));
vi.mock("../module/production/services/station-cutting-execution.service", () => ({ executeStationCutting }));
vi.mock("../module/production/services/station-cutting.service", () => ({
  readStationCutting: vi.fn(),
  debitStationCutting: vi.fn(),
  scanStationCutting: vi.fn(),
}));
vi.mock("../module/production/controllers/production.controller", () => ({
  buildAuditContext: () => ({}),
}));

const operationId = "9fd430cc-b4aa-4ac5-ad5a-474305ed7fef";
const route = "/api/v1/production/station/cutting/:ofId/:operationId/execution";
const endpoint = route.replace(":ofId", "4").replace(":operationId", operationId);

function application() {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json({ limit: 512 }));
  app.post(route, (req, _res, next) => {
    req.station = { user: { id: 8, role: "operator" } } as NonNullable<typeof req.station>;
    next();
  }, executeCutting);
  app.use(errorHandler);
  return app;
}

function start() {
  return request(application()).post(endpoint).send({
    command: "start",
    payload: { of_id: 4, operation_id: operationId, activity_code: "PRODUCTION" },
  });
}

const privateDetail = "internal relation reference; tenant-123";
function pgFailure(code: string, message: string) {
  return Object.assign(new DatabaseError(message, 0, "error"), { code, detail: privateDetail });
}

describe("Réponses HTTP de l’exécution Découpe", () => {
  let logLines: string[];
  beforeEach(() => {
    executeStationCutting.mockReset();
    logLines = [];
    setLogSinkForTests((line) => logLines.push(line));
  });
  afterEach(() => setLogSinkForTests(null));

  it.each([
    ["OF_PREPARATION_REQUIRED: terminer et valider le dossier de préparation", "OF_PREPARATION_REQUIRED", "fiche d’autocontrôle"],
    ["OF_DOSSIER_REQUIRED: valider le dossier complet avant planning", "OF_DOSSIER_REQUIRED", "Validez le dossier complet"],
    ["OF_PROGRAMMING_REQUIRED: terminer la programmation avant démarrage", "OF_PROGRAMMING_REQUIRED", "Terminez la programmation"],
    ["OF_COVERED_BY_CONSOLIDATION: utiliser l'OF producteur", "OF_COVERED_BY_CONSOLIDATION", "Ouvrez l’OF producteur"],
  ])("renvoie le motif métier pour %s", async (message, code, advice) => {
    executeStationCutting.mockRejectedValueOnce(pgFailure("23514", message));

    const response = await start().expect(409);

    expect(executeStationCutting).toHaveBeenCalledOnce();
    expect(response.body).toMatchObject({ success: false, code, message: expect.stringContaining(advice) });
    expect(response.body).not.toHaveProperty("details");
    expect(response.text).not.toContain(privateDetail);
  });

  it("annonce le motif public d’une relecture de pointage échouée", async () => {
    executeStationCutting.mockRejectedValueOnce(new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", privateDetail));

    const response = await start().expect(500);

    expect(response.body).toEqual({
      success: false,
      code: "PRODUCTION_EXECUTION_READ_BACK_FAILED",
      path: endpoint,
      public_message: true,
      message: "Le résultat du pointage n’a pas pu être affiché. Actualisez le dossier pour vérifier son état avant de recommencer.",
    });
    expect(response.headers["x-request-id"]).toBeTruthy();
  });

  it("ne transmet pas un marqueur issu d’une erreur externe", async () => {
    executeStationCutting.mockRejectedValueOnce({
      status: 500,
      code: "PRODUCTION_EXECUTION_READ_BACK_FAILED",
      public_message: true,
      message: privateDetail,
    });

    const response = await start().expect(500);

    expect(response.body).toEqual({ success: false, code: "INTERNAL_ERROR", message: "Erreur serveur.", path: endpoint });
  });

  it.each([
    ["23514", "OF_PREPARATION_REQUIRED: texte non reconnu"],
    ["XX000", "OF_PREPARATION_REQUIRED: terminer et valider le dossier de préparation"],
  ])("conserve un identifiant de diagnostic pour un échec non reconnu (%s)", async (sqlstate, message) => {
    executeStationCutting.mockRejectedValueOnce(pgFailure(sqlstate, message));

    const response = await start().expect(500);

    expect(response.headers["x-request-id"]).toMatch(/^[a-f0-9-]{36}$/);
    expect(logLines.join("\n")).toContain(`"request_id":"${response.headers["x-request-id"]}"`);
    expect(response.body).toEqual({ success: false, code: "INTERNAL_ERROR", message: "Erreur serveur.", path: endpoint });
    expect(response.text).not.toContain(privateDetail);
  });

  it.each([
    [400, "INVALID_JSON", "{\"value\": \"private-token\""],
    [413, "REQUEST_BODY_TOO_LARGE", JSON.stringify({ value: "private-token".repeat(100) })],
  ] as const)("identifie l’erreur de lecture du formulaire (HTTP %s)", async (statusCode, code, body) => {
    const response = await request(application()).post(endpoint).type("json").send(body).expect(statusCode);

    expect(response.body).toMatchObject({ success: false, code });
    expect(response.text).not.toContain("private-token");
    expect(executeStationCutting).not.toHaveBeenCalled();
  });
});
