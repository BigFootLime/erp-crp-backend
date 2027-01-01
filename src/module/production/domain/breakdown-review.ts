import type { UpdateMachineBodyDTO } from "../validators/production.validators";
import { HttpError } from "../../../utils/httpError";

/** A review or an estimated repair never opens the machine for work. */
export function breakdownChange(before: string, patch: UpdateMachineBodyDTO, now = Date.now()) {
  const followUp = patch.breakdown;
  const stopped = before === "OUT_OF_SERVICE";
  const next = patch.status ?? before;
  if (followUp) {
    if (next !== "OUT_OF_SERVICE" || (!stopped && before !== "ACTIVE")) {
      throw new HttpError(409, "BREAKDOWN_STATE_CHANGED", "L’état de la machine a changé. Actualisez sa fiche.");
    }
    const review = followUp.review_at && Date.parse(followUp.review_at);
    const repair = followUp.expected_restart_at && Date.parse(followUp.expected_restart_at);
    if ((stopped && !review) || (review != null && !(Number(review) > now))) {
      throw new HttpError(422, "BREAKDOWN_REVIEW_REQUIRED", "Choisissez une heure à venir pour le prochain point.");
    }
    if (repair != null && !(Number(repair) > now)) {
      throw new HttpError(422, "BREAKDOWN_RESTART_INVALID", "Indiquez une reprise à venir ou laissez la reprise inconnue.");
    }
  }
  if (!stopped && next === "OUT_OF_SERVICE") return { event: "STOP", ...followUp };
  if (stopped && next !== "OUT_OF_SERVICE") return { event: "CLOSE" };
  if (stopped && followUp) return { event: "REVIEW", ...followUp };
  return undefined;
}
