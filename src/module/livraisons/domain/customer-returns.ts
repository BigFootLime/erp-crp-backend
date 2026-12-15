import { z } from "zod";
import { HttpError } from "../../../utils/httpError";

const uuid = z.string().guid().transform(value => value.toLowerCase());
export const customerReturnParams = z.object({ id: uuid });
export const customerReturnKey = uuid;
export const customerReturnBody = z.object({
  allocation_id: uuid,
  quantity: z.number().positive().max(999_999_999.999).refine(
    qty => Math.round(qty * 1000) / 1000 === qty,
    "Utilisez au plus trois décimales."
  ),
  reason: z.string().trim().min(3).max(500).refine(text => !text.includes("\0")),
}).strict();

export type CustomerReturnRequest = z.infer<typeof customerReturnBody> & {
  delivery_id: string;
  key: string;
};
export type CustomerReturnProof = {
  id: string;
  lot_id: string;
  lot_code: string;
  movement_id: string;
  movement_no: string;
};
export type ReturnHeader = { delivery_id: string; delivery_number: string; status: string; intercompany: boolean };
export type ReturnSource = {
  allocation_id: string; line_id: string; article_id: string; reference: string; designation: string;
  lot_id: string; lot_code: string; shipped: number; returned: number; remaining: number; unit: string;
  movement_line_id: string; movement_id: string; category: string;
};

export function replayCustomerReturn(
  saved: CustomerReturnProof & Omit<CustomerReturnRequest, "key"> & { actor_id: number },
  request: CustomerReturnRequest, actorId: number
): CustomerReturnProof & { replayed: true } {
  if (saved.actor_id !== actorId || saved.delivery_id !== request.delivery_id ||
    saved.allocation_id !== request.allocation_id || saved.quantity !== request.quantity || saved.reason !== request.reason)
    throw new HttpError(409, "CUSTOMER_RETURN_KEY_CONFLICT", "Cette clé a déjà servi pour un autre retour. Actualisez le bon.");
  const { id, lot_id, lot_code, movement_id, movement_no } = saved;
  return { id, lot_id, lot_code, movement_id, movement_no, replayed: true };
}

export function returnBlocker(header: ReturnHeader, authorized: boolean, locations: number, sources: ReturnSource[]) {
  if (!authorized) return { code: "CUSTOMER_RETURN_FORBIDDEN", message: "La réception requiert les droits de préparation du BL et de mouvement de stock." };
  if (!["SHIPPED", "DELIVERED"].includes(header.status))
    return { code: "CUSTOMER_RETURN_NOT_SHIPPED", message: "Le BL doit être expédié ou livré pour recevoir un retour." };
  if (header.intercompany) return { code: "CUSTOMER_RETURN_SOURCE_CHANGED", message: "Le retour entre établissements relève du transfert de stock." };
  if (!sources.length) return { code: "CUSTOMER_RETURN_SOURCE_CHANGED", message: "Aucune pièce avec lot et mouvement d’expédition concordants sur ce BL." };
  if (!sources.some(source => source.remaining > 0)) return { code: "CUSTOMER_RETURN_LIMIT", message: "Toutes les quantités expédiées admissibles ont déjà été reçues en retour." };
  if (locations !== 1) return { code: "CUSTOMER_RETURN_LOCATION_REQUIRED", message: "Configurez un seul emplacement de quarantaine actif en stock NEW autorisant les entrées et les sorties." };
  return null;
}

export function assertReturnSource(header: ReturnHeader, request: CustomerReturnRequest, locations: number, sources: ReturnSource[]) {
  const blocker = returnBlocker(header, true, locations, sources);
  if (blocker) throw new HttpError(409, blocker.code, blocker.message);
  const source = sources.find(item => item.allocation_id === request.allocation_id);
  if (!source || header.delivery_id !== request.delivery_id)
    throw new HttpError(409, "CUSTOMER_RETURN_SOURCE_CHANGED", "Vérifiez la ligne, le lot et le mouvement d’expédition du BL.");
  // The balance is capped and rounded down to milli-units in PostgreSQL.
  if (!(source.remaining >= request.quantity && request.quantity > 0))
    throw new HttpError(409, "CUSTOMER_RETURN_LIMIT", `Il reste ${source.remaining} ${source.unit} à retourner sur cette expédition.`);
  return source;
}
