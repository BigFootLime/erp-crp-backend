import { repoGammeProfitability } from "../repository/gamme-profitability.repository";
// src/module/gammes/services/gammes.service.ts
// GPAO B2.2 — service gammes (logique fine dans les repositories).
import type { AuditContext } from "../../pieces-techniques/repository/pieces-techniques.repository"
import {
  repoCreateGammeOperation,
  repoDeleteGammeOperation,
  repoGammePublicationReadiness,
  repoListGammeOperations,
  repoNextPhase,
  repoPublishGamme,
  repoReorderGammeOperations,
  repoUpdateGammeOperation,
  type OperationWriteInput,
} from "../repository/gamme-operations.repository"
import {
  repoCreateGamme,
  repoCreateGammeRevision,
  repoListGammesByVersion,
  repoUpdateGamme,
} from "../repository/gammes.repository"
import type {
  CreateGammeBodyDTO,
  CreateGammeRevisionBodyDTO,
  ReorderOperationsBodyDTO,
  UpdateGammeBodyDTO,
} from "../validators/gammes.validators"

export const listGammesByVersionSVC = (versionId: string) => repoListGammesByVersion(versionId)
export const createGammeSVC = (versionId: string, body: CreateGammeBodyDTO, audit: AuditContext) =>
  repoCreateGamme(versionId, body, audit)
export const updateGammeSVC = (gammeId: string, body: UpdateGammeBodyDTO, audit: AuditContext) =>
  repoUpdateGamme(gammeId, body, audit)
/** #433 — duplique une gamme figée dans un brouillon modifiable, en une transaction. */
export const createGammeRevisionSVC = (
  gammeId: string,
  body: CreateGammeRevisionBodyDTO,
  audit: AuditContext,
  idempotencyKey?: string | null
) => repoCreateGammeRevision(gammeId, body, audit, idempotencyKey)

export const listGammeOperationsSVC = (gammeId: string) => repoListGammeOperations(gammeId)
export const nextPhaseSVC = (gammeId: string, afterOperationId: string | null) =>
  repoNextPhase(gammeId, afterOperationId)
export const addGammeOperationSVC = (gammeId: string, body: OperationWriteInput, audit: AuditContext) =>
  repoCreateGammeOperation(gammeId, body, audit)
export const updateGammeOperationSVC = (
  gammeId: string,
  operationId: string,
  body: OperationWriteInput,
  audit: AuditContext
) => repoUpdateGammeOperation(gammeId, operationId, body, audit)
export const deleteGammeOperationSVC = (
  gammeId: string,
  operationId: string,
  expectedUpdatedAt: string,
  audit: AuditContext,
  renumber?: ReorderOperationsBodyDTO["renumber"]
) => repoDeleteGammeOperation(gammeId, operationId, expectedUpdatedAt, audit, renumber)
export const reorderGammeOperationsSVC = (gammeId: string, body: ReorderOperationsBodyDTO, audit: AuditContext) =>
  repoReorderGammeOperations(gammeId, body.order, audit, body.renumber)

export const gammePublicationReadinessSVC = (gammeId: string) => repoGammePublicationReadiness(gammeId)
export const publishGammeSVC = (gammeId: string, expectedUpdatedAt: string, audit: AuditContext, applyToExistingOf?: boolean) =>
  repoPublishGamme(gammeId, expectedUpdatedAt, audit, applyToExistingOf)

export const gammeProfitabilitySVC=(gammeId:string,quantity:number)=>repoGammeProfitability(gammeId,quantity);
