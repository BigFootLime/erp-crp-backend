export { canRefuseIndex, repoRefuseIndex as svcRefuseIndex } from "../repository/index-refusal.repository";
import { repoProductionWorklist } from "../repository/production-worklist.repository";
import {
  repoOfImprovementReturns,
  repoPreparationWorkbench,
  repoReviewPreparationStock,
  repoSavePreparationDecisions,
  repoSelectPreparationVersion,
} from "../repository/production-preparation.repository";
import {
  repoDownloadSelfInspection,
  repoGenerateSelfInspection,
} from "../repository/self-inspection.repository";
export const svcProductionWorklist = repoProductionWorklist;
export const svcOfImprovementReturns = repoOfImprovementReturns;
export const svcPreparationWorkbench = repoPreparationWorkbench;
export const svcReviewPreparationStock = repoReviewPreparationStock;
export const svcSavePreparationDecisions = repoSavePreparationDecisions;
export const svcSelectPreparationVersion = repoSelectPreparationVersion;
export const svcGenerateSelfInspection = repoGenerateSelfInspection;
export const svcDownloadSelfInspection = repoDownloadSelfInspection;
export { repoGenerateInspectionTemplate as svcGenerateInspectionTemplate } from '../repository/self-inspection.repository';
export { repoPrepareOperationProgramming as svcPrepareOperationProgramming, repoAssignPreparationPoste as svcAssignPreparationPoste } from '../repository/preparation-actions.repository';
export { repoSynchronizePreparationChildren as svcSynchronizePreparationChildren } from "../repository/preparation-actions.repository";
export { repoReusePreparationStock as svcReusePreparationStock } from "../repository/preparation-stock-reuse.repository";
export {
  repoSaveProgrammingTask as svcSaveProgrammingTask,
  repoImportPreparationPurchases as svcImportPreparationPurchases,
} from "../repository/preparation-actions.repository";
export {
  repoPreviewConsolidation as svcPreviewConsolidation,
  repoCreateConsolidation as svcCreateConsolidation,
  repoGetConsolidation as svcGetConsolidation,
  repoDissolveConsolidation as svcDissolveConsolidation,
} from "../repository/production-consolidation.repository";

export { repoProductionWorkbenchConfig as svcProductionWorkbenchConfig } from "../repository/production-worklist.repository";

export {
  repoCreateMachiningGroup as svcCreateMachiningGroup,
  repoGetMachiningGroup as svcGetMachiningGroup,
  repoPreviewMachiningGroup as svcPreviewMachiningGroup,
  repoUnlinkMachiningGroup as svcUnlinkMachiningGroup,
} from "../repository/machining-group.repository";
export { repoReopenPreplanDossier as svcReopenPreplanDossier } from '../repository/preparation-actions.repository';
