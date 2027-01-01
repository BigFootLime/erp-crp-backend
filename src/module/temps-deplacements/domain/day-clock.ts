export type Occurrence = "FIRST" | "SECOND";
export type ClockChange = {
  // Minutes locales qui disparaissent ou se répètent dans la journée.
  from: number; to: number; delta: number; transition_at: string;
};
type Range = { start: string; end: string; start_occurrence?: Occurrence; end_occurrence?: Occurrence };

const minute = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function affected(time: string, change?: ClockChange) {
  return Boolean(change && time && minute(time) >= change.from && minute(time) < change.to);
}

export function occurrenceForPunch(time: string, instant: string, change?: ClockChange): Occurrence | undefined {
  if (!change || change.delta > 0 || !affected(time, change)) return undefined;
  return Date.parse(instant) < Date.parse(change.transition_at) ? "FIRST" : "SECOND";
}

function elapsed(time: string, occurrence?: Occurrence, change?: ClockChange) {
  const local = minute(time);
  if (!change || local < change.from) return local;
  if (local >= change.to) return local - change.delta;
  if (change.delta > 0 || !occurrence) return NaN;
  return occurrence === "SECOND" ? local - change.delta : local;
}

export function timeIssue(time: string, occurrence?: Occurrence, change?: ClockChange) {
  if (!time) return "Renseignez le début et la fin.";
  if (!affected(time, change) || !change) return occurrence ? "Vérifiez l’heure choisie." : "";
  if (change.delta > 0) return "Cette heure n’existe pas lors du passage à l’heure d’été.";
  return occurrence ? "" : "Cette heure existe deux fois. Choisissez le passage.";
}

export function elapsedRange(row: Range, change?: ClockChange) {
  const start = elapsed(row.start, row.start_occurrence, change);
  const end = elapsed(row.end, row.end_occurrence, change);
  return { start, end };
}

export function elapsedIssue(row: Range, prior?: Range, change?: ClockChange) {
  const issue = timeIssue(row.start, row.start_occurrence, change) || timeIssue(row.end, row.end_occurrence, change);
  if (issue) return issue;
  const { start, end } = elapsedRange(row, change);
  if (start >= end) return "La fin doit suivre le début.";
  if (prior?.end && elapsedRange(prior, change).end > start) return "Cette plage chevauche la précédente.";
  return "";
}

export function elapsedTotals(rows: Range[], change?: ClockChange) {
  const periods = rows.map(row => elapsedRange(row, change));
  const work = periods.reduce((sum, item) => sum + item.end - item.start, 0);
  const span = periods.length ? periods[periods.length - 1].end - periods[0].start : 0;
  return { work, pause: span - work };
}

const paris = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// Le serveur choisit les règles du fuseau. Le poste reçoit la transition du jour
// et n'a pas à déduire le décalage selon sa propre date ou sa propre localisation.
export function parisClockChange(date: string): ClockChange | undefined {
  const midnight = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(midnight)) return undefined;
  const at = (m: number) => new Date(midnight + m * 60_000);
  const offset = (m: number) => (minute(paris.format(at(m))) - m + 2160) % 1440 - 720;
  const before = offset(-180);
  const after = offset(1260);
  if (after === before) return undefined;
  let left = -180, right = 1260;
  while (left + 1 < right) {
    const mid = Math.floor((left + right) / 2);
    if (offset(mid) === before) left = mid;
    else right = mid;
  }
  return {
    from: right + Math.min(before, after), to: right + Math.max(before, after),
    delta: after - before, transition_at: at(right).toISOString(),
  };
}
