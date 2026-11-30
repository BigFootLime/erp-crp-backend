import { Router, type RequestHandler } from "express";
import { createSecureUpload } from "../../../shared/uploads/secure-upload";
import {
  addRfqSuppliers, awardRfq, cancelRfq, createRfq, downloadRfqAttachment, getRfq, getRfqPdf, listPurchaseNeeds,
  listRfqs, orderPurchaseNeeds, saveRfqResponse, sendRfq, uploadRfqAttachment, withdrawPurchaseNeed,
} from "../controllers/material-purchasing.controller";
import { generalTermsHandlers } from "../../../shared/commercial-terms/commercial-terms.http";
import {
  requestHasElevatedAccountModuleAccess,
  requestHasGrantedAccountModuleAccess,
} from "../../access-control/context/account-module-access.context";

import { HttpError } from "../../../utils/httpError";
import { requireSupplierSandbox } from "../../supplier-sandbox/middlewares/supplier-sandbox.middleware";
import {
  roleHasCommandeFournisseurCapability,
  roleHasStrictCommandeFournisseurCapability,
  type CommandeFournisseurCapability,
} from "../domain/commande-fournisseur-rbac";
import {
  accuseReception,
  readSupplierConsultations,
  readSupplierOpenContracts,
  commandSupplierOpenContract,
  readPurchaseQualification,
  commandSupplierConsultation,
  addLigne,
  confirmPropositions,
  createCommandeFournisseur,
  deleteLigne,
  duplicateCommandeFournisseur,
  generateDocument,
  getOfficialDocument,
  getCommandeFournisseur,
  getCommandeFournisseurKpis,
  listSupplierPromiseExceptions,
  listInternalTreatmentEstimates,
  listSupplierSandboxProposals,
  reviewSupplierSandboxProposal,
  saveInternalTreatmentEstimate,
  getDocument,
  listCommandesFournisseurs,
  listOfficialDocuments,
  previewPropositions,
  previewSupplierEmail,
  resumeSupplierEmailPdf,
  reorderLignes,
  queueOfficialDocument,
  previewOfficialDocument,
  downloadOfficialDocument,
  printOfficialDocument,
  resyncReceptions,
  simulateTotaux,
  sendSupplierEmail,
  transitionCommandeFournisseur,
  updateCommandeFournisseur,
  updateLigne,
} from "../controllers/commande-fournisseur.controller";

/**
 * Routes commandes fournisseurs (#172) — montées derrière le socle default-deny
 * (`authenticateToken` global de v1.routes.ts). Chaque écriture porte en plus une garde
 * de capacité RBAC refusée par défaut ; le RBAC fin dépendant de l'état (transition) est
 * re-vérifié dans le repository une fois l'état source connu (pattern affaire #169).
 * Masquer un bouton frontend n'est jamais une autorisation.
 */
function requireCapability(
  capability: CommandeFournisseurCapability,
): RequestHandler {
  return (req, _res, next) => {
    if (
      !requestHasGrantedAccountModuleAccess(req) &&
      !roleHasCommandeFournisseurCapability(req.user?.role, capability)
    ) {
      next(
        new HttpError(
          403,
          "FORBIDDEN",
          "Votre rôle ne permet pas cette action sur les commandes fournisseurs.",
        ),
      );
      return;
    }
    next();
  };
}

/** Garde coarse de transition : la capacité fine est re-vérifiée dans le repo (état connu). */
const requireAnyTransitionCapability: RequestHandler = (req, _res, next) => {
  const role = req.user?.role;
  const capabilities: CommandeFournisseurCapability[] = [
    "submit",
    "approve",
    "send",
    "acknowledge",
    "cancel",
    "close",
  ];
  if (
    !capabilities.some((cap) => roleHasCommandeFournisseurCapability(role, cap))
  ) {
    next(
      new HttpError(
        403,
        "FORBIDDEN",
        "Votre rôle ne permet aucune transition de commande fournisseur.",
      ),
    );
    return;
  }
  next();
};

const router = Router();
const generalTerms = generalTermsHandlers(
  "commande-fournisseur",
  "SUPPLIER_PURCHASE_ORDER",
);
router.get("/:id/general-terms", requireCapability("read"), generalTerms.read);
router.put(
  "/:id/general-terms",
  requireCapability("update_draft"),
  generalTerms.select,
);
router.get(
  "/:id/official-documents/:documentId/general-terms",
  requireCapability("export"),
  generalTerms.download,
);

router.get("/", requireCapability("read"), listCommandesFournisseurs);
router.get("/kpis", requireCapability("read"), getCommandeFournisseurKpis);
router.get(
  "/promise-exceptions",
  requireCapability("read"),
  listSupplierPromiseExceptions,
);
router.get(
  "/supplier-sandbox-proposals",
  requireSupplierSandbox,
  requireCapability("read"),
  listSupplierSandboxProposals,
);
router.post(
  "/supplier-sandbox-proposals/:proposalId/review",
  requireSupplierSandbox,
  requireCapability("acknowledge"),
  reviewSupplierSandboxProposal,
);

router.post("/", requireCapability("create"), createCommandeFournisseur);
router.post("/totaux/simulate", requireCapability("read"), simulateTotaux);

router.post(
  "/propositions/preview",
  requireCapability("create"),
  previewPropositions,
);
router.post(
  "/propositions/confirm",
  requireCapability("create"),
  confirmPropositions,
);

// An ordinary module grant admits the request to the router. Sensitive purchasing
// actions still require the role capability or an elevated supplier module grant.
function requireMaterialPurchasingCapabilities(...capabilities: CommandeFournisseurCapability[]): RequestHandler {
  return (req, _res, next) => {
    const elevatedSupplierAccess = req.accountModuleAccess?.moduleKey === "commandes-fournisseurs"
      && requestHasElevatedAccountModuleAccess(req);
    if (elevatedSupplierAccess || capabilities.every(
      capability => roleHasStrictCommandeFournisseurCapability(req.user?.role, capability),
    )) {
      next();
      return;
    }

    next(new HttpError(403, "FORBIDDEN", "Votre rôle ne permet pas cette action sur les commandes fournisseurs."));
  };
}

const uploadMaterialRfqResponse = createSecureUpload("material-rfq-response", { storage: "memory" }).single("file");
router.get("/material-purchasing/needs", requireMaterialPurchasingCapabilities("read"), listPurchaseNeeds);
router.post("/material-purchasing/needs/order", requireMaterialPurchasingCapabilities("create"), orderPurchaseNeeds);
router.delete("/material-purchasing/needs/:id", requireMaterialPurchasingCapabilities("update_draft"), withdrawPurchaseNeed);
router.get("/material-purchasing/rfqs", requireMaterialPurchasingCapabilities("read", "prices"), listRfqs);
router.get("/material-purchasing/rfqs/:id", requireMaterialPurchasingCapabilities("read", "prices"), getRfq);
router.post("/material-purchasing/rfqs", requireMaterialPurchasingCapabilities("update_draft", "prices"), createRfq);
router.post("/material-purchasing/rfqs/:id/suppliers", requireMaterialPurchasingCapabilities("update_draft", "prices"), addRfqSuppliers);
router.get("/material-purchasing/rfqs/:id/pdf", requireMaterialPurchasingCapabilities("read", "prices"), getRfqPdf);
router.post("/material-purchasing/rfqs/:id/send", requireMaterialPurchasingCapabilities("send", "prices"), sendRfq);
router.put("/material-purchasing/rfqs/:id/suppliers/:supplierId/response", requireMaterialPurchasingCapabilities("update_draft", "prices"), saveRfqResponse);
router.post("/material-purchasing/rfqs/:id/suppliers/:supplierId/attachment", requireMaterialPurchasingCapabilities("update_draft", "prices"), uploadMaterialRfqResponse, uploadRfqAttachment);
router.get("/material-purchasing/rfqs/:id/suppliers/:supplierId/attachment", requireMaterialPurchasingCapabilities("read", "prices"), downloadRfqAttachment);
router.get("/material-purchasing/rfqs/:id/suppliers/:supplierId/attachments/:attachmentId", requireMaterialPurchasingCapabilities("read", "prices"), downloadRfqAttachment);
router.post("/material-purchasing/rfqs/:id/award", requireMaterialPurchasingCapabilities("create", "prices"), awardRfq);
router.post("/material-purchasing/rfqs/:id/cancel", requireMaterialPurchasingCapabilities("update_draft", "prices"), cancelRfq);

router.get("/:id", requireCapability("read"), getCommandeFournisseur);
router.get("/:id/email", requireCapability("send"), previewSupplierEmail);
router.post("/:id/email/document", requireCapability("send"), resumeSupplierEmailPdf);
router.post("/:id/email", requireCapability("send"), sendSupplierEmail);
router.get(
  "/:id/qualification",
  requireCapability("read"),
  readPurchaseQualification,
);
router.get(
  "/:id/treatment-estimates",
  requireCapability("read"),
  listInternalTreatmentEstimates,
);
router.get(
  "/:id/open-contracts",
  requireCapability("read"),
  requireCapability("prices"),
  readSupplierOpenContracts,
);
router.post(
  "/:id/open-contracts/commands",
  requireCapability("update_draft"),
  requireCapability("prices"),
  commandSupplierOpenContract,
);
router.get(
  "/:id/consultations",
  requireCapability("read"),
  requireCapability("prices"),
  readSupplierConsultations,
);
router.post(
  "/:id/consultations/commands",
  requireCapability("update_draft"),
  requireCapability("prices"),
  commandSupplierConsultation,
);
router.patch(
  "/:id",
  requireCapability("update_draft"),
  updateCommandeFournisseur,
);

router.post("/:id/lignes", requireCapability("update_draft"), addLigne);
router.put(
  "/:id/lignes/:ligneId/treatment-estimate",
  requireCapability("acknowledge"),
  saveInternalTreatmentEstimate,
);
router.post(
  "/:id/lignes/reorder",
  requireCapability("update_draft"),
  reorderLignes,
);
router.patch(
  "/:id/lignes/:ligneId",
  requireCapability("update_draft"),
  updateLigne,
);
router.delete(
  "/:id/lignes/:ligneId",
  requireCapability("update_draft"),
  deleteLigne,
);

router.post(
  "/:id/transition",
  requireAnyTransitionCapability,
  transitionCommandeFournisseur,
);
router.post("/:id/accuse", requireCapability("acknowledge"), accuseReception);

router.post("/:id/documents", requireCapability("send"), generateDocument);
router.get(
  "/:id/documents/:documentId",
  requireCapability("read"),
  getDocument,
);

// Official generated PDFs live independently from legacy attachments. Export
// capability is required for every metadata or byte surface because PO prices
// are commercially sensitive; a foreign UUID resolves as the same 404.
router.get(
  "/:id/official-documents",
  requireCapability("export"),
  listOfficialDocuments,
);
router.post(
  "/:id/official-documents",
  requireCapability("export"),
  queueOfficialDocument,
);
router.get(
  "/:id/official-documents/:documentId",
  requireCapability("export"),
  getOfficialDocument,
);
router.get(
  "/:id/official-documents/:documentId/preview",
  requireCapability("export"),
  previewOfficialDocument,
);
router.get(
  "/:id/official-documents/:documentId/download",
  requireCapability("export"),
  downloadOfficialDocument,
);
router.post(
  "/:id/official-documents/:documentId/print-intents",
  requireCapability("export"),
  printOfficialDocument,
);

router.post(
  "/:id/receptions/resync",
  requireCapability("read"),
  resyncReceptions,
);
router.post(
  "/:id/duplicate",
  requireCapability("create"),
  duplicateCommandeFournisseur,
);

export default router;
