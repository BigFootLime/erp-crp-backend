import { z } from "zod";
import { HttpError } from "../../../utils/httpError";
import { packagingPolicySchema, packagingPortions } from "./finished-packaging";

// stock_movement_lines.qty is numeric(18,3). Count whole pieces only.
const pieces = z.number().int().positive().max(999_999_999_999_999);
export const finishedBagsSchema = z.array(pieces).min(1).max(1000);
export const historicalFinishedPackagingSchema = z.object({
  quantity: pieces,
  portions: finishedBagsSchema,
  technical_version_id: z.string().guid().nullable(),
}).strict().refine(data => data.portions.reduce((sum, n) => sum + n, 0) === data.quantity,
  "Le total des sachets doit correspondre exactement à la quantité reprise.");

export function historicalFinishedPackaging(quantity: number, portions: number[], versionId: string | null) {
  const result = historicalFinishedPackagingSchema.safeParse({ quantity, portions, technical_version_id: versionId });
  if (!result.success) throw new HttpError(422, "PF_BAG_QUANTITY_INVALID",
    "Indiquez 1 à 1 000 sachets entiers et positifs couvrant exactement la quantité reprise.");
  return result.data;
}

export function historicalPackagingProposal(quantity: number, technical_version_id: string | null, policy: unknown) {
  if (!pieces.safeParse(quantity).success)
    throw new HttpError(422, "PF_BAG_QUANTITY_INVALID", "Indiquez un nombre entier positif de pièces.");
  if (!technical_version_id || policy == null)
    return { technical_version_id, source: "MANUAL" as const, policy: null, portions: [quantity] };
  const parsed = packagingPolicySchema.safeParse(policy);
  if (!parsed.success) throw new HttpError(409, "WORKSHOP_PACKAGING_INVALID",
    "Vérifiez le conditionnement de la pièce technique avant la reprise.");
  const size = parsed.data.mode === "GLOBAL" ? quantity : parsed.data.mode === "UNIT" ? 1 : parsed.data.lotSize;
  // Do not silently turn an oversized automatic print run into one bag.
  const portions = Math.ceil(quantity / size) > 1000 ? [] : packagingPortions(quantity, parsed.data);
  return { technical_version_id, source: "APPLICABLE" as const, policy: parsed.data, portions };
}
