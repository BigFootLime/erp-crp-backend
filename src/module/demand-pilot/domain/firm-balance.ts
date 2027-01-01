import { HttpError } from "../../../utils/httpError";

type RequestedQuantity = { quantity: string | number; quantity_basis: "TOTAL" | "REMAINING" };
type Allocation = { initial_quantity: string | number; shipped_quantity: string | number };

// Les révisions de date ne modifient ni les quantités fermes ni les livraisons.
export function firmBalance(row: RequestedQuantity, allocation: Allocation) {
  const shipped = Number(allocation.shipped_quantity);
  const remaining = Number(allocation.initial_quantity) - shipped;
  const requested = Number(row.quantity) - (row.quantity_basis === "TOTAL" ? shipped : 0);
  if (![remaining, requested, shipped].every(Number.isFinite) || shipped < 0)
    throw new HttpError(409, "DEMAND_PILOT_FIRM_QUANTITY_REVIEW", "Vérifiez les quantités de la commande et les livraisons.");
  const issue = remaining <= 0.000001 ? "SHIPPED" as const
    : requested < 0 || Math.abs(requested - remaining) > 0.000001 ? "AMENDMENT" as const : null;
  return { remaining, requested, issue };
}

export function requireMatchingFirmBalance(row: RequestedQuantity, allocation: Allocation) {
  const balance = firmBalance(row, allocation);
  if (balance.issue === "SHIPPED")
    throw new HttpError(409, "DEMAND_PILOT_FIRM_ALREADY_SHIPPED", "La ligne est déjà entièrement expédiée.");
  if (balance.issue === "AMENDMENT")
    throw new HttpError(409, "DEMAND_PILOT_FIRM_QUANTITY_REVIEW",
      "La quantité a changé. Vérifiez le solde de la commande avec l’ADV avant de confirmer la date.");
  return balance;
}
