import { pieceAssemblyUsage } from "../controllers/assembly-usage.controller";
import { requireMethodesCapability } from "../../methodes/middlewares/methodes-authorization.middleware"
// src/module/pieces-techniques/routes/pieces-techniques.routes.ts
import { Router, type RequestHandler } from "express"
import {
  technicalSheetSource, listTechnicalSheets, issueTechnicalSheet,
  previewTechnicalSheet, downloadTechnicalSheet, printTechnicalSheet,
} from "../controllers/technical-sheet.controller"
import { requestHasGrantedAccountModuleAccess } from "../../access-control/context/account-module-access.context";
import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { requireOfCapability } from "../../production/middlewares/of-versioning-authorization.middleware";

import { authenticateToken, authorizeRole } from "../../auth/middlewares/auth.middleware"
import { requireGedCapability } from "../../ged/middlewares/require-ged-capability"
import { createSecureUpload } from "../../../shared/uploads/secure-upload"
import { HttpError } from "../../../utils/httpError"
import {
  canValidatePieceTechnique,
  PIECE_DOCUMENT_POLICY_ROLES,
  PIECE_TECHNIQUE_DELETE_ROLES,
} from "../pieces-techniques.permissions"
import {
  abandonPieceDraft,
  createDocumentType,
  createPieceDraft,
  downloadPieceDocumentDossierPdf,
  getClientDocumentPolicy,
  getPieceDocumentDossier,
  listPieceTechniqueThreeDModels,
  getPieceDraft,
  getPieceTechniquePermissions,
  listDocumentTypes,
  listPieceDrafts,
  listVersionFrozenRequirements,
  setClientDocumentPolicy,
  setPieceCritique,
  updateDocumentType,
  updatePieceDraft,
} from "../controllers/document-policy.controller"
import {
  clientIdParamSchema,
  createDocumentTypeSchema,
  documentTypeCodeParamSchema,
  draftIdParamSchema,
  saveDraftSchema,
  setClientDocumentPolicySchema,
  setPieceCritiqueSchema,
  updateDocumentTypeSchema,
  versionIdOnlyParamSchema,
} from "../validators/document-policy.validators"
import {
  addAchat,
  addBomLine,
  addOperation,
  createPieceTechnique,
  createSubPieceTechnique,
  previewPieceTechniqueCode,
  deletePieceTechnique,
  archivePieceTechnique,
  deleteAchat,
  deleteBomLine,
  deleteOperation,
  duplicatePieceTechnique,
  downloadPieceTechniqueCreationSnapshot,
  downloadPieceTechniqueDocument,
  getPieceTechniqueFabricationTree,
  getPieceTechnique,
  getPieceTechniqueCreationSnapshot,
  linkPieceTechniqueAffaire,
  listAffairePieceTechniques,
  listPieceTechniqueAffaires,
  listPieceTechniques,
  getPieceTechniquesSummary,
  listPieceTechniqueDocuments,
  attachPieceTechniqueDocuments,
  unlinkPieceTechniqueAffaire,
  reorderAchats,
  reorderBom,
  reorderOperations,
  removePieceTechniqueDocument,
  previewPieceTechniqueCreationSnapshot,
  printPieceTechniqueCreationSnapshot,
  updateAchat,
  updateBomLine,
  updateOperation,
  updatePieceTechnique,
  updatePieceTechniqueStatus,
} from "../controllers/pieces-techniques.controller"

import {
  achatIdParamSchema,
  addAchatSchema,
  addBomLineSchema,
  addOperationSchema,
  affaireIdParamSchema,
  affaireOnlyParamSchema,
  bomLineIdParamSchema,
  createPieceTechniqueSchema,
  createSubPieceTechniqueSchema,
  documentIdParamSchema,
  idParamSchema,
  linkAffaireSchema,
  operationIdParamSchema,
  pieceTechniqueStatusSchema,
  reorderSchema,
  updateAchatSchema,
  updateBomLineSchema,
  updateOperationSchema,
  updatePieceTechniqueSchema,
  validate,
} from "../validators/pieces-techniques.validators"

import {
  createNextVersion,
  createVersion,
  listVersions,
  updateVersion,
  updateVersionStatus,
  finalizeVersion,
  publishVersion,
  preparePieceEdit,
} from "../controllers/versions.controller"
import { createOrLinkArticleFabrique, getPieceArticlePrincipal } from "../controllers/piece-article.controller"
import {
  createNextVersionSchema,
  createVersionSchema,
  updateVersionSchema,
  versionIdParamSchema,
  versionStatusSchema,
  finalizeVersionSchema,
  publishVersionSchema,
  preparePieceEditSchema,
} from "../validators/versions.validators"
import {
  getTechnicalCompleteness,
  listToolRequirements,
  replaceToolRequirements,
  requireOutillageCapability,
} from "../../outils/controllers/outillage-lifecycle.controller"

const router = Router()

// #227 — RBAC explicite. L'ancien garde testait `role.includes("admin")` : il refusait le
// Directeur, le Responsable Qualité et le Responsable Programmation (le fameux « accès
// refusé » à la validation d'un indice), acceptait tout futur rôle contenant « admin »,
// et ignorait le multi-rôles #315. Les listes vivent dans pieces-techniques.permissions.ts
// et sont comparées aux rôles réellement assignés.
const requireDeleteRole = authorizeRole(...PIECE_TECHNIQUE_DELETE_ROLES)
const requireDocumentPolicyRole = authorizeRole(...PIECE_DOCUMENT_POLICY_ROLES)
const requirePreparationPurchaseAccess: RequestHandler = (req, res, next) => {
  if (!req.body?.preparation_of) return next()
  const company = req.businessCompanyAccess?.context
  if (company && !company.module_keys.includes("production")) {
    return next(new HttpError(403, "COMPANY_MODULE_NOT_ALLOWED", "Accès à la production interdit pour cette société."))
  }
  if (!requestHasGrantedAccountModuleAccess(req)) return requireOfCapability("edit_prelaunch")(req, res, next)
  const user = req.user
  if (!user) return next(new HttpError(401, "UNAUTHORIZED", "Authentification requise."))
  void resolveAccessProfile(user.id).then(profile => {
    if (!profile) return next(new HttpError(503, "ACCESS_PROFILE_UNAVAILABLE", "Contrôle d’accès indisponible."))
    if (!profile.is_superadmin && !profile.modules.some(module => module.module_key === "production" && module.allowed)) {
      return next(new HttpError(403, "OF_CAPABILITY_REQUIRED", "L’accès à la préparation des OF est requis."))
    }
    next()
  }).catch(next)
}
const requireVersionApproval: RequestHandler = (req, _res, next) => {
  if (
    !requestHasGrantedAccountModuleAccess(req) &&
    !canValidatePieceTechnique(req.user)
  ) {
    next(
      new HttpError(
        403,
        "PIECE_VERSION_APPROVAL_FORBIDDEN",
        "Technical definition approval role required"
      )
    )
    return
  }
  next()
}

const upload = createSecureUpload("technical-document")

router.use(authenticateToken)

import {clientPlanReview} from "../controllers/client-plans.controller"
router.get("/:id/versions/:versionId/plan-review",clientPlanReview)
router.post("/:id/versions/:versionId/plan-review",clientPlanReview)
router.get("/code-preview", previewPieceTechniqueCode)
router.post("/", validate(createPieceTechniqueSchema), createPieceTechnique)
router.post("/sous-pieces", validate(createSubPieceTechniqueSchema), createSubPieceTechnique)
// #146 — Déclarée AVANT `/:id`, sinon Express interpréterait « summary » comme un
// identifiant de pièce et renverrait un 400 de validation UUID.
router.get("/summary", getPieceTechniquesSummary)

// #227 — Toutes ces routes littérales DOIVENT rester au-dessus de `/:id`.
router.get("/permissions", getPieceTechniquePermissions)
router.get("/document-types", listDocumentTypes)
router.post("/document-types", requireDocumentPolicyRole, validate(createDocumentTypeSchema), createDocumentType)
router.patch(
  "/document-types/:code",
  requireDocumentPolicyRole,
  validate(documentTypeCodeParamSchema),
  validate(updateDocumentTypeSchema),
  updateDocumentType
)
router.get("/document-policy/:clientId", validate(clientIdParamSchema), getClientDocumentPolicy)
router.put(
  "/document-policy/:clientId",
  requireDocumentPolicyRole,
  validate(clientIdParamSchema),
  validate(setClientDocumentPolicySchema),
  setClientDocumentPolicy
)
router.get("/drafts", listPieceDrafts)
router.post("/drafts", validate(saveDraftSchema), createPieceDraft)
router.get("/drafts/:draftId", validate(draftIdParamSchema), getPieceDraft)
router.put("/drafts/:draftId", validate(draftIdParamSchema), validate(saveDraftSchema), updatePieceDraft)
router.delete("/drafts/:draftId", validate(draftIdParamSchema), abandonPieceDraft)
router.get("/versions/:versionId/document-requirements", validate(versionIdOnlyParamSchema), listVersionFrozenRequirements)

router.get("/", listPieceTechniques)
router.get("/by-affaire/:affaireId", validate(affaireOnlyParamSchema), listAffairePieceTechniques)
router.get("/:id/arborescence", validate(idParamSchema), getPieceTechniqueFabricationTree)
router.get("/:id/document-dossier", validate(idParamSchema), getPieceDocumentDossier)
router.get("/:id/document-dossier/pdf", validate(idParamSchema), downloadPieceDocumentDossierPdf)
// La fiche PT reste le point d'entrée autorisé : la GED ne reçoit jamais un
// identifiant de révision choisi par le navigateur pour résoudre les modèles.
// Le visualiseur charge ensuite les octets via `/ged/versions/:id/content`,
// qui exige aussi la capacité GED `download`. Garder le même seuil ici évite
// d'annoncer un modèle à un profil qui ne peut jamais l'ouvrir.
router.get("/:id/models-3d", requireGedCapability("download"), validate(idParamSchema), listPieceTechniqueThreeDModels)
router.post("/:id/piece-critique", validate(idParamSchema), validate(setPieceCritiqueSchema), setPieceCritique)
// Root-only immutable creation snapshot. No child version/BOM/operation route
// may create or reissue this archive artifact.
router.get("/:id/creation-snapshot", validate(idParamSchema), getPieceTechniqueCreationSnapshot)
router.get("/:id/creation-snapshot/:documentId/preview", validate(idParamSchema), previewPieceTechniqueCreationSnapshot)
router.get("/:id/creation-snapshot/:documentId/download", validate(idParamSchema), downloadPieceTechniqueCreationSnapshot)
router.post("/:id/creation-snapshot/:documentId/print-intents", validate(idParamSchema), printPieceTechniqueCreationSnapshot)
router.get("/:id", validate(idParamSchema), getPieceTechnique)
router.patch("/:id", validate(idParamSchema), validate(updatePieceTechniqueSchema), updatePieceTechnique)
router.delete("/:id", requireDeleteRole, validate(idParamSchema), deletePieceTechnique)
router.post("/:id/archive",requireDeleteRole,validate(idParamSchema),archivePieceTechnique)

router.post("/:id/duplicate", validate(idParamSchema), duplicatePieceTechnique)
router.post("/:id/status", validate(idParamSchema), validate(pieceTechniqueStatusSchema), updatePieceTechniqueStatus)

// GPAO B5 — article fabriqué principal lié à la pièce
router.get("/:id/article-principal", validate(idParamSchema), getPieceArticlePrincipal)
router.post("/:id/create-or-link-article-fabrique", validate(idParamSchema), createOrLinkArticleFabrique)

// Versions / indices (GPAO B2.1) — source de vérité indice/plan/statut.
router.get("/:id/versions", validate(idParamSchema), listVersions)
router.post("/:id/prepare-edit", validate(idParamSchema), validate(preparePieceEditSchema), preparePieceEdit)
// Version-scoped technical PDF; never replaces the immutable creation receipt.
router.get("/:id/versions/:versionId/technical-sheet/source", technicalSheetSource)
router.get("/:id/versions/:versionId/technical-sheet", listTechnicalSheets)
router.post("/:id/versions/:versionId/technical-sheet", issueTechnicalSheet)
router.get("/:id/versions/:versionId/technical-sheet/:documentId/preview", previewTechnicalSheet)
router.get("/:id/versions/:versionId/technical-sheet/:documentId/download", downloadTechnicalSheet)
router.post("/:id/versions/:versionId/technical-sheet/:documentId/print-intents", printTechnicalSheet)
router.post("/:id/versions", validate(idParamSchema), validate(createVersionSchema), createVersion)
router.patch("/:id/versions/:versionId", validate(versionIdParamSchema), validate(updateVersionSchema), updateVersion)
router.patch("/:id/versions/:versionId/status", requireVersionApproval, validate(versionIdParamSchema), validate(versionStatusSchema), updateVersionStatus)
router.post("/:id/versions/:versionId/finalize", requireVersionApproval, requireMethodesCapability("gamme_publish"), validate(versionIdParamSchema), validate(finalizeVersionSchema), finalizeVersion)
router.post("/:id/versions/:versionId/publish", requireVersionApproval, validate(versionIdParamSchema), validate(publishVersionSchema), publishVersion)
router.post("/:id/versions/:versionId/create-next", validate(versionIdParamSchema), validate(createNextVersionSchema), createNextVersion)
router.get(
  "/:id/versions/:versionId/completeness",
  requireOutillageCapability("read"),
  getTechnicalCompleteness
)
router.put(
  "/:id/versions/:versionId/tool-requirements",
  requireOutillageCapability("configure"),
  replaceToolRequirements
)
router.get(
  "/:id/versions/:versionId/tool-requirements",
  requireOutillageCapability("read"),
  listToolRequirements
)

router.get("/:id/assemblages", validate(idParamSchema), pieceAssemblyUsage)
router.post("/:id/nomenclature", validate(idParamSchema), validate(addBomLineSchema), addBomLine)
router.patch("/:id/nomenclature/:lineId", validate(bomLineIdParamSchema), validate(updateBomLineSchema), updateBomLine)
router.delete("/:id/nomenclature/:lineId", validate(bomLineIdParamSchema), deleteBomLine)
router.post("/:id/nomenclature/reorder", validate(idParamSchema), validate(reorderSchema), reorderBom)

router.post("/:id/operations", validate(idParamSchema), validate(addOperationSchema), addOperation)
router.patch("/:id/operations/:opId", validate(operationIdParamSchema), validate(updateOperationSchema), updateOperation)
router.delete("/:id/operations/:opId", validate(operationIdParamSchema), deleteOperation)
router.post("/:id/operations/reorder", validate(idParamSchema), validate(reorderSchema), reorderOperations)

router.post("/:id/achats", validate(idParamSchema), validate(addAchatSchema), (req,res,next)=>req.body?.gamme_operation_id ? requireMethodesCapability("gamme_operation_write")(req,res,next) : next(), requirePreparationPurchaseAccess, addAchat)
router.patch("/:id/achats/:achatId", validate(achatIdParamSchema), validate(updateAchatSchema), (req,res,next)=>req.body?.gamme_operation_id !== undefined ? requireMethodesCapability("gamme_operation_write")(req,res,next) : next(), requirePreparationPurchaseAccess, updateAchat)
router.delete("/:id/achats/:achatId", validate(achatIdParamSchema), deleteAchat)
router.post("/:id/achats/reorder", validate(idParamSchema), validate(reorderSchema), reorderAchats)

router.get("/:id/affaires", validate(idParamSchema), listPieceTechniqueAffaires)
router.post("/:id/affaires", validate(idParamSchema), validate(linkAffaireSchema), linkPieceTechniqueAffaire)
router.delete("/:id/affaires/:affaireId", validate(affaireIdParamSchema), unlinkPieceTechniqueAffaire)

router.get("/:id/documents", validate(idParamSchema), listPieceTechniqueDocuments)
router.post("/:id/documents", validate(idParamSchema), upload.array("documents[]"), attachPieceTechniqueDocuments)
router.delete("/:id/documents/:docId", validate(documentIdParamSchema), removePieceTechniqueDocument)
router.get("/:id/documents/:docId/file", validate(documentIdParamSchema), downloadPieceTechniqueDocument)

export default router
