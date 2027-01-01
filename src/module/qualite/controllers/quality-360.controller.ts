import { recordHistory } from "../../../shared/provenance/record-history";
// Contrôleurs Qualité 360 (#228).
//
// Chaque handler : valide (Zod strict) → construit le contexte d'acteur →
// délègue au service. Aucune règle métier ici, aucun `storage_path` renvoyé,
// aucune décision prise côté client.

import type { Request, RequestHandler } from "express";
import { ZodError, type ZodTypeAny, type z } from "zod";

import { asyncHandler } from "../../../utils/asyncHandler";
import { HttpError } from "../../../utils/httpError";
import { requestHasElevatedAccountModuleAccess } from '../../access-control/context/account-module-access.context';
import { roleHasQualityCapability } from '../domain/quality-policy';
import { getClientIp, parseDevice } from "../../../utils/requestMeta";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";

import type { QualityActor } from "../repository/quality-360.repository";
import {
  cancelEmptyExecutionSchema,
  autocontrolCaptureSchema,
  consumeDerogationSchema,
  assignQualityCauseSchema,
  createQualityCostSchema,
  createDeliveryPolicySchema,
  createDerogationSchema,
  createExecutionSchema,
  createPlanSchema,
  decideExecutionSchema,
  deliveryPolicyTransitionSchema,
  derogationTransitionSchema,
  eligibilityQuerySchema,
  executionPreviewSchema,
  ofOperationExecutionContextSchema,
  idParamSchema,
  executionInstrumentsSchema,
  listDerogationsQuerySchema,
  listExecutionsQuerySchema,
  listPlansQuerySchema,
  ncTransitionSchema,
  planApplicabilityQuerySchema,
  planTransitionSchema,
  qualityCenterQuerySchema,
  qualityIntelligenceQuerySchema,
  qualityInvestigationQuerySchema,
  recordMeasurementsSchema,
  reviseDeliveryPolicySchema,
  revisePlanSchema,
  updatePlanSchema,
  updateDeliveryPolicySchema,
  upsertAnalysisSchema,
} from "../validators/quality-360.validators";
import {
  svcCancelEmptyExecution,
  svcRecordAutocontrolCapture,
  svcConsumeDerogation,
  svcAssignQualityCause,
  svcCreateQualityCost,
  svcCreateDeliveryPolicy,
  svcCreateDerogation,
  svcCreateExecution,
  svcCreatePlan,
  svcDecideExecution,
  svcEvaluateEligibility,
  svcGetDeliveryPolicy,
  svcGetDerogation,
  svcGetExecution,
  svcExecutionInstruments,
  svcGetNcAnalysis,
  svcGetPlan,
  svcListDerogations,
  svcListDeliveryPolicies,
  svcListExecutions,
  svcListPlans,
  svcPlanApplicability,
  svcPreviewExecution,
  svcOfOperationExecutionContext,
  svcPreviewVerdict,
  svcQualityCenter,
  svcQualityIntelligence,
  svcQualityInvestigation,
  svcRecordMeasurements,
  svcReviseDeliveryPolicy,
  svcRevisePlan,
  svcTransitionDerogation,
  svcTransitionDeliveryPolicy,
  svcTransitionNc,
  svcTransitionPlan,
  svcUpdatePlan,
  svcUpdateDeliveryPolicy,
  svcUpsertNcAnalysis,
} from "../services/quality-360.service";

/* -------------------------------------------------------------------------- */
/* Politique globale de liberation des BL                                     */
/* -------------------------------------------------------------------------- */

export const ofOperationExecutionContext: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(ofOperationExecutionContextSchema, { params: req.params });
  res.json(await svcOfOperationExecutionContext(params.ofId, params.operationId));
});

export const listDeliveryPolicies: RequestHandler = asyncHandler(async (_req, res) => {
  const items = await svcListDeliveryPolicies();
  res.json({ items, total: items.length });
});

export const getDeliveryPolicy: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  const out = await svcGetDeliveryPolicy(params.id);
  if (!out) notFound("Politique de liberation");
  res.json(out);
});

export const createDeliveryPolicy: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(createDeliveryPolicySchema, { body: req.body });
  const out = await svcCreateDeliveryPolicy({ body, actor: buildActor(req), idempotencyKey: idempotencyKey(req) });
  res.status(201).json(out);
});

export const updateDeliveryPolicy: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(updateDeliveryPolicySchema, { params: req.params, body: req.body });
  const out = await svcUpdateDeliveryPolicy({ id: parsed.params.id, body: parsed.body, actor: buildActor(req) });
  if (!out) notFound("Politique de liberation");
  res.json(out);
});

export const transitionDeliveryPolicy: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(deliveryPolicyTransitionSchema, { params: req.params, body: req.body });
  const out = await svcTransitionDeliveryPolicy({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  if (!out) notFound("Politique de liberation");
  res.json(out);
});

export const reviseDeliveryPolicy: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(reviseDeliveryPolicySchema, { params: req.params, body: req.body });
  const out = await svcReviseDeliveryPolicy({
    id: parsed.params.id,
    revisionReason: parsed.body.revision_reason,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  if (!out) notFound("Politique de liberation");
  res.status(201).json(out);
});

/**
 * Parse strict avec mapping par champ : le frontend peut recoller chaque
 * message sur son input (ADR-0016) au lieu d'afficher une erreur générique.
 * Sans ce garde, une ZodError remonterait en 500 via le gestionnaire global.
 */
function parseOrThrow<S extends ZodTypeAny>(schema: S, payload: unknown): z.infer<S> {
  const parsed = schema.safeParse(payload);
  if (parsed.success) return parsed.data;
  const error: ZodError = parsed.error;
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const path = issue.path.filter((segment) => segment !== "body" && segment !== "params").join(".") || "_";
    (fieldErrors[path] ??= []).push(issue.message);
  }
  throw new HttpError(422, "QUALITY_VALIDATION_ERROR", "Champs invalides.", { fields: fieldErrors });
}

function buildActor(req: Request): QualityActor {
  const user = req.user;
  if (!user || typeof user.id !== "number") {
    throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  }
  const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null;
  const device = parseDevice(userAgent);
  return {
    user_id: user.id,
    role: typeof user.role === "string" ? user.role : null,
    ip: getClientIp(req),
    user_agent: userAgent,
    device_type: device.device_type,
    os: device.os,
    browser: device.browser,
    path: req.originalUrl ?? null,
    page_key: typeof req.headers["x-page-key"] === "string" ? req.headers["x-page-key"] : null,
    client_session_id:
      typeof req.headers["x-client-session-id"] === "string"
        ? req.headers["x-client-session-id"]
        : typeof req.headers["x-session-id"] === "string"
          ? req.headers["x-session-id"]
          : null,
    request_id: typeof req.headers["x-request-id"] === "string" ? req.headers["x-request-id"] : null,
  };
}

function idempotencyKey(req: Request): string | null {
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" ? raw : null;
}

function notFound(entity: string): never {
  throw new HttpError(404, "NOT_FOUND", `${entity} introuvable.`);
}

/* -------------------------------------------------------------------------- */
/* Plans                                                                      */
/* -------------------------------------------------------------------------- */

export const listPlans: RequestHandler = asyncHandler(async (req, res) => {
  const filters = parseOrThrow(listPlansQuerySchema, req.query);
  const out = await svcListPlans(filters);
  res.json({ items: out.items, total: out.total, page: filters.page, pageSize: filters.pageSize });
});

export const getPlan: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  const out = await svcGetPlan(params.id);
  if (!out) notFound("Plan de contrôle");
  res.json({ ...out, ...await recordHistory(req,"quality_control_plan",params.id) });
});

export const createPlan: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(createPlanSchema, { body: req.body });
  const out = await svcCreatePlan({
    body,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  res.status(201).json(out);
});

export const updatePlan: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(updatePlanSchema, { params: req.params, body: req.body });
  const out = await svcUpdatePlan({ id: parsed.params.id, body: parsed.body, actor: buildActor(req) });
  if (!out) notFound("Plan de contrôle");
  res.json(out);
});

export const transitionPlan: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(planTransitionSchema, { params: req.params, body: req.body });
  const out = await svcTransitionPlan({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
  });
  if (!out) notFound("Plan de contrôle");
  res.json(out);
});

export const revisePlan: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(revisePlanSchema, { params: req.params, body: req.body });
  const out = await svcRevisePlan({
    id: parsed.params.id,
    revisionReason: parsed.body.revision_reason,
    actor: buildActor(req),
  });
  if (!out) notFound("Plan de contrôle");
  res.status(201).json(out);
});

export const planApplicability: RequestHandler = asyncHandler(async (req, res) => {
  const query = parseOrThrow(planApplicabilityQuerySchema, req.query);
  res.json(await svcPlanApplicability(query));
});

/* -------------------------------------------------------------------------- */
/* Exécutions                                                                 */
/* -------------------------------------------------------------------------- */

export const listExecutions: RequestHandler = asyncHandler(async (req, res) => {
  const filters = parseOrThrow(listExecutionsQuerySchema, req.query);
  const out = await svcListExecutions(filters);
  res.json({ items: out.items, total: out.total, page: filters.page, pageSize: filters.pageSize });
});

export const getExecution: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  const out = await svcGetExecution(params.id);
  if (!out) notFound("Contrôle");
  const canCancel = out && ['PLANNED','IN_PROGRESS'].includes(out.status) && !out.validation_date
    && out.measurements?.length === 0 && out.ledger
    && Object.entries(out.ledger).filter(([key]) => key !== 'population').every(([,value]) => value === 0)
    && (requestHasElevatedAccountModuleAccess(req) || roleHasQualityCapability(req.user?.role, 'release_decide'));
  const canRecord = requestHasElevatedAccountModuleAccess(req) || roleHasQualityCapability(req.user?.role, "measurement_write");
  res.json({ ...out, can_cancel_empty: Boolean(canCancel), can_record_measurements: canRecord });
});

export const listExecutionInstruments: RequestHandler = asyncHandler(async (req, res) => {
  const { params, query } = parseOrThrow(executionInstrumentsSchema, { params: req.params, query: req.query });
  res.json(await svcExecutionInstruments(params.id, query.characteristic_key));
});

export const cancelEmptyExecution: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(cancelEmptyExecutionSchema, { params: req.params, body: req.body });
  const out = await svcCancelEmptyExecution({ id: parsed.params.id, body: parsed.body, actor: buildActor(req) });
  if (!out) notFound('Contrôle');
  res.json(out);
});

export const previewExecution: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(executionPreviewSchema, { body: req.body });
  res.json(await svcPreviewExecution(body));
});

export const createExecution: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(createExecutionSchema, { body: req.body });
  const out = await svcCreateExecution({
    body,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  res.status(201).json(out);
});

export const recordMeasurements: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(recordMeasurementsSchema, { params: req.params, body: req.body });
  const out = await svcRecordMeasurements({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
  });
  if (!out) notFound("Contrôle");
  res.json(out);
});

export const recordAutocontrolCapture: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(autocontrolCaptureSchema, { params: req.params, body: req.body });
  const out = await svcRecordAutocontrolCapture({ id: parsed.params.id, body: parsed.body,
    actor: buildActor(req), idempotencyKey: idempotencyKey(req) });
  if (!out) notFound("Contrôle");
  res.json(out);
});

export const previewVerdict: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  const out = await svcPreviewVerdict(params.id);
  if (!out) notFound("Contrôle");
  res.json(out);
});

export const decideExecution: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(decideExecutionSchema, { params: req.params, body: req.body });
  const out = await svcDecideExecution({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  if (!out) notFound("Contrôle");
  res.json(out);
});

/* -------------------------------------------------------------------------- */
/* Dérogations                                                                */
/* -------------------------------------------------------------------------- */

export const listDerogations: RequestHandler = asyncHandler(async (req, res) => {
  const filters = parseOrThrow(listDerogationsQuerySchema, req.query);
  const out = await svcListDerogations(filters);
  res.json({ items: out.items, total: out.total, page: filters.page, pageSize: filters.pageSize });
});

export const getDerogation: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  const out = await svcGetDerogation(params.id);
  if (!out) notFound("Dérogation");
  res.json({ ...out, ...await recordHistory(req,"quality_derogation",params.id) });
});

export const createDerogation: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(createDerogationSchema, { body: req.body });
  res.status(201).json(await svcCreateDerogation({ body, actor: buildActor(req) }));
});

export const transitionDerogation: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(derogationTransitionSchema, { params: req.params, body: req.body });
  const out = await svcTransitionDerogation({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
  });
  if (!out) notFound("Dérogation");
  res.json(out);
});

export const consumeDerogation: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(consumeDerogationSchema, { params: req.params, body: req.body });
  const out = await svcConsumeDerogation({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
    idempotencyKey: idempotencyKey(req),
  });
  if (!out) notFound("Dérogation");
  res.status(201).json(out);
});

/* -------------------------------------------------------------------------- */
/* Non-conformités : analyse guidée et transitions                             */
/* -------------------------------------------------------------------------- */

export const getNcAnalysis: RequestHandler = asyncHandler(async (req, res) => {
  const { params } = parseOrThrow(idParamSchema, { params: req.params });
  res.json({ steps: await svcGetNcAnalysis(params.id) });
});

export const upsertNcAnalysis: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(upsertAnalysisSchema, { params: req.params, body: req.body });
  const out = await svcUpsertNcAnalysis({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
  });
  if (!out) notFound("Non-conformité");
  res.json(out);
});

export const transitionNc: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(ncTransitionSchema, { params: req.params, body: req.body });
  const out = await svcTransitionNc({
    id: parsed.params.id,
    body: parsed.body,
    actor: buildActor(req),
  });
  if (!out) notFound("Non-conformité");
  res.json(out);
});

/* -------------------------------------------------------------------------- */
/* Éligibilité et centre Qualité                                              */
/* -------------------------------------------------------------------------- */

export const evaluateEligibility: RequestHandler = asyncHandler(async (req, res) => {
  const query = parseOrThrow(eligibilityQuerySchema, req.query);
  res.json(await svcEvaluateEligibility(query));
});

export const qualityCenter: RequestHandler = asyncHandler(async (req, res) => {
  const query = parseOrThrow(qualityCenterQuerySchema, req.query);
  res.json(await svcQualityCenter({ horizonDays: query.horizon_days }));
});

export const qualityIntelligence: RequestHandler = asyncHandler(async (req, res) => {
  const query = parseOrThrow(qualityIntelligenceQuerySchema, req.query);
  res.json(await svcQualityIntelligence(query));
});

export const qualityInvestigation: RequestHandler = asyncHandler(async (req, res) => {
  const query = parseOrThrow(qualityInvestigationQuerySchema, req.query);
  const actor = buildActor(req);
  const out = await svcQualityInvestigation({ query, role: actor.role });
  await repoInsertAuditLog({
    user_id: actor.user_id,
    body: {
      event_type: "ACTION",
      action: "qualite.investigation.read",
      page_key: actor.page_key,
      entity_type: query.type,
      entity_id: query.id,
      path: actor.path,
      client_session_id: actor.client_session_id,
      details: {
        coverage: out.coverage.state,
        nodes: out.graph.summary.node_count,
        edges: out.graph.summary.edge_count,
        missing_link_count: out.coverage.missing_link_count,
      },
    },
    ip: actor.ip,
    user_agent: actor.user_agent,
    device_type: actor.device_type,
    os: actor.os,
    browser: actor.browser,
  });
  res.json(out);
});

export const createQualityCost: RequestHandler = asyncHandler(async (req, res) => {
  const { body } = parseOrThrow(createQualityCostSchema, { body: req.body });
  res.status(201).json(
    await svcCreateQualityCost({
      body,
      actor: buildActor(req),
      idempotencyKey: idempotencyKey(req),
    })
  );
});

export const assignQualityCause: RequestHandler = asyncHandler(async (req, res) => {
  const parsed = parseOrThrow(assignQualityCauseSchema, { params: req.params, body: req.body });
  res.json(await svcAssignQualityCause({ id: parsed.params.id, body: parsed.body, actor: buildActor(req) }));
});
