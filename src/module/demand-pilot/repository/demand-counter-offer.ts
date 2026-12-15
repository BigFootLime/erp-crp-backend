import { HttpError } from "../../../utils/httpError";
import type { DemandRow } from "../types/demand-pilot.types";

/** Shared by the inbox, the locked decision, the draft and the simulation.
 * Only the latest proposal for this exact revision can govern its date. */
export const counterOfferSql = `(SELECT jsonb_build_object('id',o.id,'due_date',o.due_date,'customer_message',o.customer_message,'status',o.status) FROM public.demand_counter_offers o
  WHERE o.revision_id=r.id ORDER BY o.created_at DESC,o.id DESC LIMIT 1)`;

type DatedDemand = Pick<DemandRow, "need_date" | "counter_offer">;

function agreement(row: DatedDemand) {
  const offer = row.counter_offer;
  // CHECKED means the worker tried the decision. It does not certify capacity.
  return offer?.status === "AGREED" || offer?.status === "CHECKED" ? offer : null;
}

export function demandPreparationDate(row: DatedDemand & Pick<DemandRow, "accepted_need_date">) {
  return agreement(row)?.due_date ?? row.accepted_need_date ?? row.need_date;
}

export function resolveDemandDecisionDate(
  row: DatedDemand,
  input: { action: "ACCEPT" | "COUNTER" | "REVIEW" | "REJECT"; confirmedNeedDate?: string | null },
  expectedCounterId?: string,
) {
  const requested = input.confirmedNeedDate ?? row.need_date;
  if (input.action !== "ACCEPT") return { date: requested, agreed: false };
  const offer = row.counter_offer;
  if (expectedCounterId && (offer?.id !== expectedCounterId || offer.status !== "AGREED"))
    throw new HttpError(409, "COUNTER_CHANGED", "La proposition a changé. Rechargez l’échéance.");
  if (offer?.status === "OPEN")
    throw new HttpError(409, "COUNTER_ANSWER_REQUIRED", "Réponse du client attendue.");
  const matched = agreement(row);
  if (!matched) return { date: requested, agreed: false };
  if (input.confirmedNeedDate != null && input.confirmedNeedDate !== matched.due_date)
    throw new HttpError(409, "COUNTER_DATE_CHANGED", "La date ne correspond pas à l’accord du client. Rechargez l’échéance.");
  return { date: matched.due_date, agreed: true };
}
