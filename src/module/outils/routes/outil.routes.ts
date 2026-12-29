// src/module/outils/routes/outils.routes.ts
import { Router } from "express";
import { toolTargetChoices, toolMovementJournal } from "../controllers/tool-targets";
import { outilController, outilSupportController } from "../controllers/outil.controller";
import { authenticateToken } from "../../auth/middlewares/auth.middleware";
import { asyncHandler } from "../../../utils/asyncHandler";
import {
  outillageFabricantUpload,
  outillageFamilleUpload,
  outillageGeometrieUpload,
  outillageToolUpload,
} from "../utils/outillage-upload";
import {
  createToolParameterVersion,
  getToolLifecycle,
  listAllocations,
  requireOutillageCapability,
  reserveTool,
  transitionAllocation,
} from "../controllers/outillage-lifecycle.controller";
import { getCatalogue, getCatalogueAsset } from "../controllers/outil-catalogue.controller";
import { getMasterToolSuppliers, getPriceVariationReport, getToolIndicativePriceHistory, getToolSupplierOffers, postToolSupplierOffer, rejectLegacyToolSupplierWrite } from "../controllers/outil-supplier-catalogue.controller";

const router = Router();

/**
 * =========================
 * SUPPORT (référentiels)
 * =========================
 */
router.get("/familles", asyncHandler(outilSupportController.getFamilles));
router.post("/familles", authenticateToken, requireOutillageCapability("configure"), outillageFamilleUpload.single("image"), asyncHandler(outilSupportController.postFamille));
router.patch("/familles/:id", authenticateToken, requireOutillageCapability("configure"), outillageFamilleUpload.single("image"), asyncHandler(outilSupportController.patchFamille));
router.get("/fabricants", asyncHandler(outilSupportController.getFabricants));
router.post(
  "/fabricants",
  authenticateToken,
  requireOutillageCapability("configure"),
  outillageFabricantUpload.single("logo"),
  asyncHandler(outilSupportController.postFabricant)
);
router.patch(
  "/fabricants/:id",
  authenticateToken,
  requireOutillageCapability("configure"),
  outillageFabricantUpload.single("logo"),
  asyncHandler(outilSupportController.patchFabricant)
);

// Canonical supplier directory lives under /fournisseurs. This read projection
// contains only master suppliers qualified for the outillage domain.
router.get("/fournisseurs", authenticateToken, requireOutillageCapability("read"), asyncHandler(getMasterToolSuppliers));
router.post("/fournisseurs", authenticateToken, requireOutillageCapability("configure"), rejectLegacyToolSupplierWrite);
router.patch("/fournisseurs/:id", authenticateToken, requireOutillageCapability("configure"), rejectLegacyToolSupplierWrite);

router.get("/geometries", asyncHandler(outilSupportController.getGeometries));
router.post("/geometries", authenticateToken, requireOutillageCapability("configure"), outillageGeometrieUpload.single("image"), asyncHandler(outilSupportController.postGeometrie));
router.patch("/geometries/:id", authenticateToken, requireOutillageCapability("configure"), outillageGeometrieUpload.single("image"), asyncHandler(outilSupportController.patchGeometrie));
router.get("/revetements", asyncHandler(outilSupportController.getRevetements));
router.post("/revetements", authenticateToken, requireOutillageCapability("configure"), asyncHandler(outilSupportController.postRevetement));

router.get("/aretes", asyncHandler(outilSupportController.getAretes));

/**
 * =========================
 * OUTILS (listing / détails)
 * =========================
 */

// ✅ Nouveau listing filtré/paginé (cards UI)
// GET /outils? id_famille=1&id_geometrie=2&q=abc&only_in_stock=true&limit=50&offset=0
router.get("", asyncHandler(outilController.getFiltered));
router.get("/workshop-page", authenticateToken, requireOutillageCapability("read"), asyncHandler(outilController.getWorkshopPage));
router.get("/summary", authenticateToken, asyncHandler(outilController.getSummary));
router.get("/destinations", authenticateToken, requireOutillageCapability("read"), asyncHandler(toolTargetChoices));
router.get("/movement-journal", authenticateToken, requireOutillageCapability("read"), asyncHandler(toolMovementJournal));
router.get("/recent-movements", authenticateToken, requireOutillageCapability("read"), asyncHandler(outilController.getRecentMovements));
router.get("/import-batches/summary", authenticateToken, asyncHandler(outilController.getImportBatchesSummary));

// Private catalogue sources must precede /:id routes and never be exposed by static hosting.
router.get("/catalogue", authenticateToken, requireOutillageCapability("read"), getCatalogue);
router.get("/catalogue/assets/:filename", authenticateToken, requireOutillageCapability("read"), getCatalogueAsset);

// SOL-20 — cycle de vie corrélé. Déclaré avant /:id pour ne jamais être
// interprété comme un identifiant d'outil.
router.get("/allocations", authenticateToken, requireOutillageCapability("read"), asyncHandler(listAllocations));
router.post("/allocations", authenticateToken, requireOutillageCapability("operate"), asyncHandler(reserveTool));
router.post("/allocations/:allocationId/issue", authenticateToken, requireOutillageCapability("operate"), asyncHandler(transitionAllocation("ISSUE")));
router.post("/allocations/:allocationId/return", authenticateToken, requireOutillageCapability("operate"), asyncHandler(transitionAllocation("RETURN")));
router.post("/allocations/:allocationId/break", authenticateToken, requireOutillageCapability("operate"), asyncHandler(transitionAllocation("BREAK")));
router.post("/allocations/:allocationId/wear", authenticateToken, requireOutillageCapability("operate"), asyncHandler(transitionAllocation("WEAR")));
router.post("/allocations/:allocationId/cancel", authenticateToken, requireOutillageCapability("operate"), asyncHandler(transitionAllocation("CANCEL")));
router.get("/:id/lifecycle", authenticateToken, requireOutillageCapability("read"), asyncHandler(getToolLifecycle));
router.post("/:id/parameter-versions", authenticateToken, requireOutillageCapability("configure"), asyncHandler(createToolParameterVersion));

// ✅ Low stock
router.get("/low-stock", authenticateToken, asyncHandler(outilController.getLowStock));
router.get("/rapports/variations-prix", authenticateToken, requireOutillageCapability("read"), asyncHandler(getPriceVariationReport));

// ✅ Détail par id
router.get("/:id/pricing", authenticateToken, requireOutillageCapability("read"), asyncHandler(outilController.getPricing));
router.get("/:id/offres-fournisseurs", authenticateToken, requireOutillageCapability("read"), asyncHandler(getToolSupplierOffers));
router.post("/:id/offres-fournisseurs", authenticateToken, requireOutillageCapability("configure"), asyncHandler(postToolSupplierOffer));
router.get("/:id/prix/history", authenticateToken, requireOutillageCapability("read"), asyncHandler(getToolIndicativePriceHistory));
router.get("/:id", authenticateToken, requireOutillageCapability("read"), asyncHandler(outilController.getById));

// ✅ Lookup par code barre (référence fabricant)
router.get("/ref_fabricant/:ref_fabricant", asyncHandler(outilController.getByReferenceFabricant));

/**
 * =========================
 * OUTILS (création)
 * =========================
 */
router.post(
  "/",
  authenticateToken,
  requireOutillageCapability("configure"),
  outillageToolUpload.fields([
    { name: "esquisse", maxCount: 1 },
    { name: "plan", maxCount: 1 },
    { name: "image", maxCount: 1 },
  ]),
  asyncHandler(outilController.create)
);

router.patch(
  "/:id",
  authenticateToken,
  requireOutillageCapability("configure"),
  outillageToolUpload.fields([
    { name: "esquisse", maxCount: 1 },
    { name: "plan", maxCount: 1 },
    { name: "image", maxCount: 1 },
  ]),
  asyncHandler(outilController.update)
);

router.delete("/:id", authenticateToken, requireOutillageCapability("configure"), asyncHandler(outilController.remove));

/**
 * =========================
 * STOCK (mouvements)
 * =========================
 */

// ➖ Sortie stock (manuel, par id_outil)
router.post("/sortie", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.sortieStock));
router.post("/retour", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.retourStock));

// ➕ Réappro (manuel, par id_outil)
router.post("/reapprovisionner", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.reapprovisionner));

// 📷 Scan sortie (barcode)
router.post("/scan/sortie", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.scanSortie));

// 📷 Scan entrée (barcode)
router.post("/scan/entree", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.scanEntree));

// 🧾 Inventaire set (quantité absolue)
router.post("/inventaire/set", authenticateToken, requireOutillageCapability("operate"), asyncHandler(outilController.inventaireSet));

export default router;
