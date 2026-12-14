import { readGammeProfitability } from "../controllers/gammes.controller";
import { profitabilityQuerySchema } from "../validators/gammes.validators";
// src/module/gammes/routes/gammes.routes.ts — monté sur /gammes
//
// Les routes de LECTURE et d'ÉCRITURE des opérations déclarent désormais leur
// capacité Méthodes (refus par défaut). Elles restent montées aux mêmes URL :
// aucun écran existant ne change d'adresse.
import { Router } from "express"
import { authenticateToken } from "../../auth/middlewares/auth.middleware"
import { requireMethodesCapability } from "../../methodes/middlewares/methodes-authorization.middleware"
import {
  previewOperationSettings,
  applyOperationSettings,
  addGammeOperation,
  createGammeRevision,
  deleteGammeOperation,
  listGammeOperations,
  nextGammeOperationPhase,
  publishGamme,
  readGammePublicationReadiness,
  reorderGammeOperations,
  updateGamme,
  updateGammeOperation,
} from "../controllers/gammes.controller"
import {
  addGammeOperationSchema,
  createGammeRevisionSchema,
  deleteGammeOperationSchema,
  gammeIdParamSchema,
  nextPhaseQuerySchema,
  operationIdParamSchema,
  publishGammeSchema,
  reorderOperationsSchema,
  updateGammeOperationSchema,
  updateGammeSchema,
  validate,
} from "../validators/gammes.validators"

const router = Router()
router.use(authenticateToken)

router.post("/:gammeId/operations/:operationId/atelier/preview",
  requireMethodesCapability("gamme_operation_write"), validate(operationIdParamSchema), previewOperationSettings)
router.post("/:gammeId/operations/:operationId/atelier/apply",
  requireMethodesCapability("gamme_operation_write"), validate(operationIdParamSchema), applyOperationSettings)

router.patch("/:gammeId", validate(gammeIdParamSchema), validate(updateGammeSchema), updateGamme)

/**
 * #433 — Révision d'une gamme figée.
 *
 * Écrire une gamme applicable reste INTERDIT ; en préparer une révision est une
 * écriture Méthodes ordinaire, soumise à la même capacité que l'ajout d'une
 * opération — c'est bien ce que l'utilisateur veut faire au bout du parcours.
 */
router.post(
  "/:gammeId/revisions",
  requireMethodesCapability("gamme_operation_write"),
  validate(gammeIdParamSchema),
  validate(createGammeRevisionSchema),
  createGammeRevision
)

/* Opérations. */
router.get(
  "/:gammeId/operations",
  requireMethodesCapability("gamme_operation_read"),
  validate(gammeIdParamSchema),
  listGammeOperations
)
// Déclaré AVANT `/:gammeId/operations/:operationId` : sans cela, « next-phase »
// et « reorder » seraient capturés comme des identifiants d'opération.
router.get(
  "/:gammeId/operations/next-phase",
  requireMethodesCapability("gamme_operation_read"),
  validate(gammeIdParamSchema),
  validate(nextPhaseQuerySchema),
  nextGammeOperationPhase
)
router.patch(
  "/:gammeId/operations/reorder",
  requireMethodesCapability("gamme_operation_write"),
  validate(gammeIdParamSchema),
  validate(reorderOperationsSchema),
  reorderGammeOperations
)
router.post(
  "/:gammeId/operations",
  requireMethodesCapability("gamme_operation_write"),
  validate(gammeIdParamSchema),
  validate(addGammeOperationSchema),
  addGammeOperation
)
router.patch(
  "/:gammeId/operations/:operationId",
  requireMethodesCapability("gamme_operation_write"),
  validate(operationIdParamSchema),
  validate(updateGammeOperationSchema),
  updateGammeOperation
)
router.delete(
  "/:gammeId/operations/:operationId",
  requireMethodesCapability("gamme_operation_write"),
  validate(operationIdParamSchema),
  validate(deleteGammeOperationSchema),
  deleteGammeOperation
)

/* Publication : figer une gamme pour la production est un acte distinct. */
router.get(
  "/:gammeId/publication",
  requireMethodesCapability("gamme_operation_read"),
  validate(gammeIdParamSchema),
  readGammePublicationReadiness
)
router.post(
  "/:gammeId/publish",
  requireMethodesCapability("gamme_publish"),
  validate(gammeIdParamSchema),
  validate(publishGammeSchema),
  publishGamme
)

router.get("/:gammeId/profitability",requireMethodesCapability("gamme_operation_read"),requireMethodesCapability("tarif_read"),validate(gammeIdParamSchema),validate(profitabilityQuerySchema),readGammeProfitability);

export default router
