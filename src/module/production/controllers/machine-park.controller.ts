import { asyncHandler } from "../../../utils/asyncHandler";
import type {Request} from "express";
import {maintenanceManager} from "../domain/operator-maintenance";
import { getDocumentStoragePath, resolveCerpStoragePath } from "../../../utils/cerpStorage";
import { HttpError } from "../../../utils/httpError";
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download";
import { cleanupIncomingUploadStaging } from "../../../shared/uploads/secure-upload";
import { buildAuditContext } from "./production.controller";
import {
  createMachineMaintenanceEventSchema,
  createMachineMaintenancePlanSchema,
  createMachineDocumentSchema,
  createMachineUnavailabilitySchema,
  listMachineUnavailabilitySchema,
  machineMaintenancePlanIdParamSchema,
  machineDocumentIdParamSchema,
  machineParkIdParamSchema,
  machineUnavailabilityIdParamSchema,
  reactivateMachineSchema,
  updateMachineMaintenancePlanSchema,
  uploadMachineDocumentSchema,
} from "../validators/machine-park.validators";
import {
  svcArchiveMachineUnavailability,
  svcCreateMachineMaintenanceEvent,
  svcCreateMachineMaintenancePlan,
  svcCreateMachineDocument,
  svcCreateMachineUnavailability,
  svcGetMachineParkContext,
  svcGetMachineDocumentForDownload,
  svcListMachineMaintenanceEvents,
  svcListMachineMaintenancePlans,
  svcListMachineUnavailability,
  svcReactivateMachine,
  svcRemoveMachineDocument,
  svcUpdateMachineMaintenancePlan,
  svcUploadMachineDocument,
} from "../services/machine-park.service";

export const getMachineParkContext = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const result = await svcGetMachineParkContext(id);
  if (!result) {
    res.status(404).json({ error: "MACHINE_NOT_FOUND" });
    return;
  }
  res.json(result);
});

export const listMachineUnavailability = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const query = listMachineUnavailabilitySchema.parse({ query: req.query }).query;
  res.json(await svcListMachineUnavailability(id, query));
});

export const createMachineUnavailability = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const body = createMachineUnavailabilitySchema.parse({ body: req.body }).body;
  res.status(201).json(await svcCreateMachineUnavailability({ machineId: id, body, audit: buildAuditContext(req) }));
});

export const archiveMachineUnavailability = asyncHandler(async (req, res) => {
  const { params: { id, unavailabilityId }, query } = machineUnavailabilityIdParamSchema.parse({ params: req.params, query: req.query });
  await svcArchiveMachineUnavailability({ machineId: id, unavailabilityId, expected: query, audit: buildAuditContext(req) });
  res.status(204).send();
});

export const listMachineMaintenancePlans = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  res.json(await svcListMachineMaintenancePlans(id));
});

function assertMaintenanceManager(req:Request){
  if(!maintenanceManager([req.user?.role,req.user?.primary_role,...(req.user?.roles??[])]))throw new HttpError(403,"MAINTENANCE_MANAGER_REQUIRED","La définition des contrôles nécessite un responsable maintenance, la direction ou l’administration.");
}

export const createMachineMaintenancePlan = asyncHandler(async (req, res) => {
  assertMaintenanceManager(req);
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const body = createMachineMaintenancePlanSchema.parse({ body: req.body }).body;
  res.status(201).json(await svcCreateMachineMaintenancePlan({ machineId: id, body, audit: buildAuditContext(req) }));
});

export const updateMachineMaintenancePlan = asyncHandler(async (req, res) => {
  assertMaintenanceManager(req);
  const { id, planId } = machineMaintenancePlanIdParamSchema.parse({ params: req.params }).params;
  const body = updateMachineMaintenancePlanSchema.parse({ body: req.body }).body;
  res.json(await svcUpdateMachineMaintenancePlan({ machineId: id, planId, body, audit: buildAuditContext(req) }));
});

export const listMachineMaintenanceEvents = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  res.json(await svcListMachineMaintenanceEvents(id));
});

export const createMachineMaintenanceEvent = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const body = createMachineMaintenanceEventSchema.parse({ body: req.body }).body;
  res.status(201).json(await svcCreateMachineMaintenanceEvent({ machineId: id, body, audit: buildAuditContext(req) }));
});

export const reactivateMachine = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const { expected_updated_at } = reactivateMachineSchema.parse({ body: req.body }).body;
  await svcReactivateMachine({ machineId: id, expectedUpdatedAt: expected_updated_at, audit: buildAuditContext(req) });
  res.status(204).send();
});

export const createMachineDocument = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  const body = createMachineDocumentSchema.parse({ body: req.body }).body;
  res.status(201).json(await svcCreateMachineDocument({ machineId: id, body, audit: buildAuditContext(req) }));
});

export const uploadMachineDocument = asyncHandler(async (req, res) => {
  const { id } = machineParkIdParamSchema.parse({ params: req.params }).params;
  if (!req.file) throw new HttpError(400, "MACHINE_DOCUMENT_FILE_REQUIRED", "A document file is required.");
  const rawData = typeof req.body?.data === "string" ? req.body.data : null;
  if (!rawData) {
    await cleanupIncomingUploadStaging([req.file]);
    throw new HttpError(400, "MACHINE_DOCUMENT_METADATA_REQUIRED", "Document metadata is required.");
  }
  let parsedData: unknown;
  try {
    parsedData = JSON.parse(rawData);
  } catch {
    await cleanupIncomingUploadStaging([req.file]);
    throw new HttpError(400, "INVALID_JSON", "Invalid JSON payload in 'data'.");
  }
  const validation = uploadMachineDocumentSchema.safeParse({ body: parsedData });
  if (!validation.success) {
    await cleanupIncomingUploadStaging([req.file]);
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      "Document metadata is invalid.",
      validation.error.flatten()
    );
  }
  const body = validation.data.body;
  res.status(201).json(await svcUploadMachineDocument({ machineId: id, body, file: req.file, audit: buildAuditContext(req) }));
});

export const downloadMachineDocument = asyncHandler(async (req, res) => {
  const { id, documentId } = machineDocumentIdParamSchema.parse({ params: req.params }).params;
  const document = await svcGetMachineDocumentForDownload({ machineId: id, documentId, audit: buildAuditContext(req) });
  if (!document) throw new HttpError(404, "MACHINE_DOCUMENT_NOT_FOUND", "Machine document not found.");
  const baseDirectory = getDocumentStoragePath("machines");
  const absolutePath = resolveCerpStoragePath(document.storage_path, baseDirectory);
  const download = req.query.download === "true" || req.query.download === "1";
  await sendSecureStoredFile(res, {
    filePath: absolutePath,
    allowedRoots: [baseDirectory],
    filename: document.original_name,
    mimeType: document.mime_type,
    download,
  });
});

export const removeMachineDocument = asyncHandler(async (req, res) => {
  const { id, documentId } = machineDocumentIdParamSchema.parse({ params: req.params }).params;
  await svcRemoveMachineDocument({ machineId: id, documentId, audit: buildAuditContext(req) });
  res.status(204).send();
});
