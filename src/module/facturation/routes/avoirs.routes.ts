import { Router } from "express";
import { getCreditDeliveryLinks } from "../../livraisons/controllers/customer-return.controller";
import {
  createAvoir,
  deleteAvoir,
  generateAvoirPdf,
  getAvoir,
  getAvoirPdf,
  listAvoirs,
  updateAvoir,
} from "../controllers/avoirs.controller";
import { avoirLegalArchive } from "../controllers/finance-legal-archive.controller";
import { requireFinanceCapability } from "../middlewares/finance-authorization.middleware";
import {
  getElectronicCreditNote,
  queueElectronicCreditNote,
  reconcileElectronicCreditNote,
} from "../electronic-invoicing/electronic-invoice.controller";
import {
  createAvoirDraftWorkflow,
  issueAvoirWorkflow,
  listAvoirEligibleLines,
  previewAvoirWorkflow,
  requestAvoirValidationWorkflow,
  validateAvoirWorkflow,
} from "../controllers/avoir-workflow.controller";

const router = Router();

router.get(
  "/workflow/invoices/:id/eligible-lines",
  requireFinanceCapability("read"),
  listAvoirEligibleLines
);
router.post("/workflow/preview", requireFinanceCapability("credit_write"), previewAvoirWorkflow);
router.post("/workflow/drafts", requireFinanceCapability("credit_write"), createAvoirDraftWorkflow);
router.post(
  "/workflow/:id/request-validation",
  requireFinanceCapability("request_validation"),
  requestAvoirValidationWorkflow
);
router.post(
  "/workflow/:id/validate",
  requireFinanceCapability("validate"),
  validateAvoirWorkflow
);
router.post("/workflow/:id/issue", requireFinanceCapability("credit_issue"), issueAvoirWorkflow);
router.get("/:id/electronic-invoicing", requireFinanceCapability("einvoice_read"), getElectronicCreditNote);
router.post("/:id/electronic-invoicing/submissions", requireFinanceCapability("einvoice_submit"), queueElectronicCreditNote);
router.post("/:id/electronic-invoicing/reconcile", requireFinanceCapability("einvoice_reconcile"), reconcileElectronicCreditNote);
router.get("/:id/official-documents", requireFinanceCapability("documents_read"), avoirLegalArchive.list);
router.get("/:id/official-documents/:documentId", requireFinanceCapability("documents_read"), avoirLegalArchive.get);
router.get("/:id/official-documents/:documentId/preview", requireFinanceCapability("documents_read"), avoirLegalArchive.preview);
router.get("/:id/official-documents/:documentId/download", requireFinanceCapability("documents_read"), avoirLegalArchive.download);
router.post("/:id/official-documents/:documentId/print-intents", requireFinanceCapability("documents_read"), avoirLegalArchive.print);

router.get("/", requireFinanceCapability("read"), listAvoirs);
router.get("/:id/delivery-links", requireFinanceCapability("read"), getCreditDeliveryLinks);
router.get("/:id", requireFinanceCapability("read"), getAvoir);
router.get("/:id/pdf", requireFinanceCapability("documents_read"), getAvoirPdf);
router.post("/", requireFinanceCapability("credit_write"), createAvoir);
router.post("/:id/pdf", requireFinanceCapability("credit_write"), generateAvoirPdf);
router.patch("/:id", requireFinanceCapability("credit_write"), updateAvoir);
router.delete("/:id", requireFinanceCapability("settings_manage"), deleteAvoir);

export default router;
