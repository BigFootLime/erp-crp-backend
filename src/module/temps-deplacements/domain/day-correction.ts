import { z } from "zod";
import { choicesSchema, workingPeriod } from "./workday-benefits";
import type { HrTimeEvent } from "../types/temps-deplacements.types";
import { elapsedIssue, elapsedTotals, occurrenceForPunch, parisClockChange, type Occurrence } from "./day-clock";

const hhmm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Heure attendue au format HH:mm.");
const occurrence = z.enum(["FIRST","SECOND"]).optional();
const interval = z.object({
  start: hhmm, end: z.union([hhmm, z.literal("24:00")]),
  start_occurrence: occurrence, end_occurrence: occurrence,
}).strict();
const dayFields = z.object({
  date: z.iso.date(),
  ranges: z.array(interval).max(16),
  event_ids: z.array(z.string().guid()).max(512),
  previous_id: z.string().guid().nullable(),
  choices: choicesSchema.optional(),
  rectify: z.boolean().optional(),
}).strict();
export const dayProposal = dayFields.superRefine(({ date, ranges, choices }, ctx) => {
  const change = parisClockChange(date);
  const working = choices && (workingPeriod(choices.morning) || workingPeriod(choices.afternoon));
  if ((!ranges.length && (!choices || working)) || (choices && !working && ranges.length)) {
    ctx.addIssue({code:"custom", path:["ranges"], message:"Vérifiez les horaires et le motif de la journée."});
  }
  ranges.forEach((range, i) => {
    const issue = elapsedIssue(range, ranges[i-1], change);
    if (issue) ctx.addIssue({code:"custom", path:["ranges",i,"end"], message:issue});
  });
});

export type DayProposal = z.infer<typeof dayProposal>;
export const DAY_FORMAT = "CERP_DAY_RANGES_V1";
const stored = z.object({
  format: z.literal(DAY_FORMAT), proposal: dayFields, minutes: z.number().int().nonnegative(),
  pause_minutes: z.number().int().nonnegative().optional(),
  before_minutes: z.number().int().nonnegative(),
  before: z.array(interval),
  original_status:z.enum(["DRAFT","TO_REVIEW","VALIDATED","EXPORTED"]).optional(),
  proposed_counts:z.object({trips:z.number().int(),tickets:z.number().int()}).optional(),
});
export type DayEvidence = z.infer<typeof stored>;
export function parseDayEvidence(value: unknown): DayEvidence | undefined {
  const valid = stored.safeParse(value);
  return valid.success ? valid.data : undefined;
}

const clock = new Intl.DateTimeFormat("fr-FR", {timeZone:"Europe/Paris", hour:"2-digit", minute:"2-digit", hourCycle:"h23"});
export function rangeTotals(ranges: DayProposal["ranges"], date?: string) {
  return elapsedTotals(ranges, date ? parisClockChange(date) : undefined);
}

export function attendanceEvents<T extends Pick<HrTimeEvent,"event_type">>(events: T[]) {
  return events.filter(event => ["IN","OUT","BREAK_START","BREAK_END"].includes(event.event_type));
}

export function snapshotMatches(proposal:DayProposal, events:HrTimeEvent[]) {
  const actual = attendanceEvents(events);
  return actual.length === proposal.event_ids.length && actual.every((event,i) => event.id === proposal.event_ids[i]);
}

export function closedRanges(events: Pick<HrTimeEvent,"event_type"|"event_time">[], date?: string) {
  const change = date ? parisClockChange(date) : undefined;
  let opening: Occurrence | undefined;
  const ranges: DayProposal["ranges"] = [];
  let start: string | null = null;
  for (const event of attendanceEvents(events)) {
    const time = clock.format(new Date(event.event_time));
    const occurrence = occurrenceForPunch(time, event.event_time, change);
    if (event.event_type === "IN" || event.event_type === "BREAK_END") {
      start = time;
      opening = occurrence;
    } else if (start !== null) {
      ranges.push({start, end:time, ...(opening ? { start_occurrence: opening } : {}),
        ...(occurrence ? { end_occurrence: occurrence } : {})});
      start = null;
    }
  }
  return ranges;
}
