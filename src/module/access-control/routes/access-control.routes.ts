// src/module/access-control/routes/access-control.routes.ts
import { Router, type RequestHandler } from "express";

import { authenticateToken } from "../../auth/middlewares/auth.middleware";
import { requireRecentMfaForMutations } from "../../auth/middlewares/mfa-assurance.middleware";
import * as controller from "../controllers/access-control.controller";
import { requireSuperadmin } from "../middlewares/require-superadmin";
import { commonRightsReadOnly } from "../services/common-rights";

const router = Router();

// Aucun `authorizeRole` ici : le statut superadmin n'est pas un rôle métier et ne
// doit pas pouvoir être obtenu par une attribution de rôle depuis /admin/users.
router.use(authenticateToken, requireSuperadmin, requireRecentMfaForMutations);
const requireCommonRightsWriter: RequestHandler = (_req, res, next) => {
  if (commonRightsReadOnly()) {
    res.status(403).json({
      code: "COMMON_ACCESS_PRODUCTION_REQUIRED",
      message: "Les droits sont communs à toutes les bases. Modifiez-les depuis la Production.",
    });
    return;
  }
  next();
};

router.get("/overview", controller.getOverview);
router.get("/users/:userId/sensitive-capabilities", controller.getSensitiveCapabilities);
router.put("/users/:userId/sensitive-capabilities/:capability", requireCommonRightsWriter, controller.putSensitiveCapability);
router.get("/events", controller.getAccessEvents);
router.get("/reviews", controller.getAccessReviews);
router.post("/reviews", controller.postAccessReview);
router.get("/reviews/:reviewId", controller.getAccessReview);
router.put("/reviews/:reviewId/users/:userId/decision", controller.putAccessReviewDecision);
router.post("/reviews/:reviewId/close", controller.postCloseAccessReview);
router.put("/modules/:moduleKey/default", requireCommonRightsWriter, controller.putModuleDefault);
router.put("/users/:userId/modules/:moduleKey", requireCommonRightsWriter, controller.putUserModuleAccess);
router.put("/users/:userId/modules", requireCommonRightsWriter, controller.putUserModulesBulk);
router.post("/unlock-all", requireCommonRightsWriter, controller.postUnlockAll);

export default router;
