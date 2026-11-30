import { normalizeCommandeArContentSnapshot, sha256Canonical } from "./commande-ar-fingerprint";

export const AR_REVISION_WORKFLOW_STATUSES = new Set([
  "AR_ENVOYE", "EN_PRODUCTION", "PRODUCTION_TERMINEE", "CONTROLE_QUALITE", "PRET_LIVRAISON",
]);

export type ArPromiseRevisionProof = {
  kind: "DELIVERY_PROMISE_REVISION";
  token: string;
  previous_ar_id: string;
  roots: Array<{id: string; version: string; revision_event_id: string}>;
};

export function readArPromiseRevisionProof(snapshot: unknown): ArPromiseRevisionProof | null {
  if (!snapshot || typeof snapshot !== "object" || !("ar_promise_revision" in snapshot)) return null;
  const proof = snapshot.ar_promise_revision as Partial<ArPromiseRevisionProof> | null;
  if (proof?.kind !== "DELIVERY_PROMISE_REVISION" || typeof proof.previous_ar_id !== "string" ||
    typeof proof.token !== "string" || !/^[a-f0-9]{64}$/.test(proof.token) || !Array.isArray(proof.roots) || !proof.roots.length ||
    proof.roots.some(root => typeof root?.id !== "string" || typeof root.version !== "string" ||
      typeof root.revision_event_id !== "string")) return null;
  return proof as ArPromiseRevisionProof;
}

function canonicalQuantity(value: unknown) {
  const decimal = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(decimal)) return null;
  const [whole, fractional] = decimal.split(".");
  const integer = whole.replace(/^0+(?=\d)/, "");
  const fraction = fractional?.replace(/0+$/, "") ?? "";
  return fraction ? `${integer}.${fraction}` : integer;
}

/** Compare the customer’s date commitments, regardless of PDF status or
 * whether a single date was stored as a promise schedule. */
export function arPromiseSchedule(lines: Array<Record<string, unknown>>) {
  const schedules = [];
  for (const line of lines) {
    const promised = Array.isArray(line.promise_schedule) && line.promise_schedule.length
      ? line.promise_schedule
      : [{ quantity: line.quantite, due_date: line.delai_client ?? null }];
    const parts = [];
    for (const part of promised) {
      if (!part || typeof part !== "object") return null;
      const quantity = canonicalQuantity(part.quantity);
      const dueDate = part.due_date == null ? null : String(part.due_date).slice(0, 10);
      if (!quantity || (dueDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate))) return null;
      parts.push({quantity,due_date:dueDate});
    }
    schedules.push(parts.sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? "")));
  }
  return schedules;
}

/** A revised AR can replace the customer’s dates only. Internal scheduling
 * and workflow state may already have progressed since the initial send. */
export function onlyArPromiseDatesChanged(previous: unknown, current: unknown): boolean {
  const stable = (input: unknown) => {
    const snapshot = normalizeCommandeArContentSnapshot(input);
    if (!snapshot) return null;
    const { statut: _workflow, ...header } = snapshot.header;
    const lines = snapshot.lines.map(({delai_client: _delivery, delai_interne: _workshop, promise_schedule: _schedule, ...line}) => line);
    return sha256Canonical({header,lines,general_terms:snapshot.general_terms});
  };
  const before = stable(previous);
  return before !== null && before === stable(current);
}
