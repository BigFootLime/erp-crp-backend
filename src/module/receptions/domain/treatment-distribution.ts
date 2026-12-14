import { HttpError } from "../../../utils/httpError";
import type { SubcontractReturnControlBody } from "../validators/receipt-processing.validators";

type Inspection = Pick<SubcontractReturnControlBody,
  "verdict" | "appearance" | "quantityGood" | "disposition" | "goodAppearanceConfirmed" | "comment">;

export function treatmentDistribution(quantity: number, body: Inspection) {
  const full = body.verdict === "CONFORME";
  // Older clients could only report a complete rejection, with a supplier NC.
  const quantityGood = body.quantityGood ?? (full ? quantity : 0);
  const quantityIsolated = quantity - quantityGood;
  if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(quantityGood) || quantityGood < 0 ||
      quantityGood > quantity || (body.quantityGood != null && !Number.isSafeInteger(quantityGood)) ||
      full !== (quantityIsolated === 0) || (full && (body.disposition || body.appearance !== "OK"))) {
    throw new HttpError(422, "SUBCONTRACT_RETURN_QUANTITY_INVALID", "Répartissez exactement les pièces reçues entre bonnes et isolées.");
  }
  if (!full && (!body.comment?.trim() || (body.quantityGood != null && !body.disposition))) {
    throw new HttpError(422, "SUBCONTRACT_RETURN_DISPOSITION_REQUIRED", "Décrivez le défaut puis choisissez le traitement des pièces à isoler.");
  }
  if (!full && quantityGood > 0 && body.goodAppearanceConfirmed !== true) {
    throw new HttpError(422, "SUBCONTRACT_RETURN_SORT_REQUIRED", "Séparez les pièces défectueuses et confirmez le contrôle des pièces bonnes.");
  }
  return { quantityGood, quantityIsolated, ...(!full ? {
    disposition: body.disposition ?? "SUPPLIER_NC", goodAppearanceConfirmed: quantityGood > 0,
  } : {}) };
}

export function inspectedGoodQuantity(source: {quantity: number; recorded?: {
  verdict: "CONFORME" | "NON_CONFORME"; appearance: "OK" | "NOK";
  goodAppearanceConfirmed?: boolean; quantityGood?: number; quantityIsolated?: number;
} | null}) {
  const r = source.recorded;
  if (!r) return 0;
  if (r.verdict === "CONFORME") return r.appearance === "OK" ? source.quantity : 0;
  return r.goodAppearanceConfirmed && r.quantityGood != null && r.quantityGood > 0 && r.quantityIsolated != null &&
    r.quantityIsolated > 0 && r.quantityGood + r.quantityIsolated === source.quantity ? r.quantityGood : 0;
}
