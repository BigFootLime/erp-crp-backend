import { makeIndexReworkSheet } from "../services/index-rework-sheet";
import { canValidateTechnicalDossier } from "../domain/technical-dossier-approval";
import { preplanCorrectionSchema } from '../validators/production-workbench.validators';
import { requestHasGrantedAccountModuleAccess } from '../../access-control/context/account-module-access.context';
import { roleHasOfCapability } from '../domain/of-rbac';
import { svcReopenPreplanDossier } from '../services/production-workbench.service';
import type { Request } from "express";
import { consumableRights } from "./consumable-procurement.controller";
import { redactOfPreparationPrices } from "../domain/of-purchase-price-visibility";
import { operationProgrammingSchema, manualPosteSchema } from '../validators/production-workbench.validators';
import { svcAssignPreparationPoste } from '../services/production-workbench.service';
import { svcPrepareOperationProgramming } from '../services/production-workbench.service';
import { svcGenerateInspectionTemplate } from '../services/production-workbench.service';
import { svcProductionWorkbenchConfig } from "../services/production-workbench.service";
import { z } from "zod";
import { svcSynchronizePreparationChildren } from "../services/production-workbench.service";
import { indexActionSchema, stockReuseSchema } from "../validators/production-workbench.validators";
import { canRefuseIndex, svcRefuseIndex, svcReusePreparationStock } from "../services/production-workbench.service";
import {
  programmingTaskSchema,
  importPurchasesSchema,
} from "../validators/production-workbench.validators";
import {
  svcSaveProgrammingTask,
  svcImportPreparationPurchases,
} from "../services/production-workbench.service";
import {
  consolidationSchema,
  createConsolidationSchema,
  dissolveConsolidationSchema,
} from "../validators/production-workbench.validators";
import {
  svcPreviewConsolidation,
  svcCreateConsolidation,
  svcGetConsolidation,
  svcDissolveConsolidation,
} from "../services/production-workbench.service";
import { asyncHandler } from "../../../utils/asyncHandler";
import { buildAuditContext } from "./production.controller";
import { ofIdParamSchema } from "../validators/production.validators";
import {
  worklistQuerySchema,
  preparationReviewSchema,
  preparationVersionSchema,
  savePreparationDecisionsSchema,
} from "../validators/production-workbench.validators";
import {
  svcProductionWorklist,
  svcOfImprovementReturns,
  svcPreparationWorkbench,
  svcReviewPreparationStock,
  svcSavePreparationDecisions,
  svcSelectPreparationVersion,
  svcGenerateSelfInspection,
  svcDownloadSelfInspection,
} from "../services/production-workbench.service";

async function presentPreparation<T extends { sources?: unknown; of?: unknown }>(
  req: Request,
  load: () => Promise<T>,
) {
  const { prices } = await consumableRights(req);
  const data = await load();
  return prices ? data : redactOfPreparationPrices(data);
}

export const synchronizePreparationChildren = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcSynchronizePreparationChildren(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      z
        .object({ expected_updated_at: z.string().min(1) })
        .strict()
        .parse(req.body).expected_updated_at,
      buildAuditContext(req),
    )),
  );
});
export const assignPreparationPoste = asyncHandler(async (req,res) => {
  res.json(await presentPreparation(req, () => svcAssignPreparationPoste(ofIdParamSchema.parse({params:req.params}).params.id,
    manualPosteSchema.parse(req.body),buildAuditContext(req))));
});
export const reopenPreplanDossier = asyncHandler(async (req,res) => {
  res.json(await presentPreparation(req, () => svcReopenPreplanDossier(
    ofIdParamSchema.parse({params:req.params}).params.id, preplanCorrectionSchema.parse(req.body), buildAuditContext(req),
  )));
});
export const prepareOperationProgramming = asyncHandler(async (req,res) => {
  res.json(await presentPreparation(req, () => svcPrepareOperationProgramming(ofIdParamSchema.parse({params:req.params}).params.id,
    operationProgrammingSchema.parse(req.body),buildAuditContext(req))));
});
export const reusePreparationStock = asyncHandler(async (req, res) => {
  if (req.body?.disposition === "REFUSAL" || req.body?.disposition === "DIRECT" || req.body?.disposition === "INDEX_REWORK") {
    const id = ofIdParamSchema.parse({params: req.params}).params.id;
    const input = indexActionSchema.parse(req.body);
    res.json(await presentPreparation(req, () => svcRefuseIndex(id, input, buildAuditContext(req))));
    return;
  }
  res.json(
    await presentPreparation(req, () => svcReusePreparationStock(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      stockReuseSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const saveProgrammingTask = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcSaveProgrammingTask(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      programmingTaskSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const importPreparationPurchases = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcImportPreparationPurchases(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      importPurchasesSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const productionWorklist = asyncHandler(async (req, res) => {
  res.json(await svcProductionWorklist(worklistQuerySchema.parse(req.query)));
});
export const previewConsolidation = asyncHandler(async (req, res) => {
  res.json(await svcPreviewConsolidation(consolidationSchema.parse(req.body)));
});
export const createConsolidation = asyncHandler(async (req, res) => {
  res
    .status(201)
    .json(
      await svcCreateConsolidation(
        createConsolidationSchema.parse(req.body),
        buildAuditContext(req),
      ),
    );
});
export const getConsolidation = asyncHandler(async (req, res) => {
  res.json(await svcGetConsolidation(z.string().guid().parse(req.params.id)));
});
export const dissolveConsolidation = asyncHandler(async (req, res) => {
  res.json(
    await svcDissolveConsolidation(
      z.string().guid().parse(req.params.id),
      dissolveConsolidationSchema.parse(req.body),
      buildAuditContext(req),
    ),
  );
});
export const ofImprovementReturns = asyncHandler(async (req, res) => {
  res.json(await svcOfImprovementReturns(ofIdParamSchema.parse({ params: req.params }).params.id));
});
export const downloadIndexReworkSheet = asyncHandler(async(req,res)=>{
  const id=ofIdParamSchema.parse({params:req.params}).params.id;
  const pdf=await makeIndexReworkSheet(id);
  res.set("Cache-Control","private, no-store").attachment("fiche-reprise-"+id+".pdf").type("application/pdf").send(pdf);
});
export const preparationWorkbench = asyncHandler(async (req, res) => {
  const data = await presentPreparation(req, () => svcPreparationWorkbench(ofIdParamSchema.parse({ params: req.params }).params.id));
  const mayEdit = requestHasGrantedAccountModuleAccess(req) || roleHasOfCapability(req.user?.role,'edit_prelaunch');
  res.json({ ...data, can_refuse_index: canRefuseIndex(req.user?.role) && (requestHasGrantedAccountModuleAccess(req) || roleHasOfCapability(req.user?.role,'quality_decision')), ...(!mayEdit ? { preplan_correction: undefined } : {}), can_validate: canValidateTechnicalDossier(req.user) });
});
export const savePreparationDecisions = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcSavePreparationDecisions(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      savePreparationDecisionsSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const selectPreparationVersion = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcSelectPreparationVersion(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      preparationVersionSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const reviewPreparationStock = asyncHandler(async (req, res) => {
  res.json(
    await presentPreparation(req, () => svcReviewPreparationStock(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      preparationReviewSchema.parse(req.body),
      buildAuditContext(req),
    )),
  );
});
export const generateSelfInspection = asyncHandler(async (req, res) => {
  const body = z
    .object({ expected_updated_at: z.string().min(1) })
    .strict()
    .parse(req.body);
  res.json(
    await presentPreparation(req, () => svcGenerateSelfInspection(
      ofIdParamSchema.parse({ params: req.params }).params.id,
      body.expected_updated_at,
      buildAuditContext(req),
    )),
  );
});
export const generateInspectionTemplate = asyncHandler(async (req,res) => {
  const id=ofIdParamSchema.parse({params:req.params}).params.id;
  const body=z.object({expected_updated_at:z.string().min(1)}).strict().parse(req.body);
  const pdf=await svcGenerateInspectionTemplate(id,body.expected_updated_at,buildAuditContext(req));
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',`attachment; filename="MD07-E-OF-${id}.xlsx"`);
  res.send(pdf);
});
export const downloadSelfInspection = asyncHandler(async (req, res) => {
  const params = z
    .object({
      id: z.coerce.number().int().positive(),
      sheetId: z.string().guid(),
    })
    .parse(req.params);
  const pdf = await svcDownloadSelfInspection(
    params.id,
    params.sheetId,
    buildAuditContext(req),
  );
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="autocontrole-OF-${params.id}.pdf"`,
  );
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(pdf);
});

export const productionWorkbenchConfig = asyncHandler(async (_req, res) => {
  const {materialWorkflowEnabled}=await import('../services/of-dossier.service');
  res.json({...await svcProductionWorkbenchConfig(),material_workflow_enabled:await materialWorkflowEnabled()});
});
