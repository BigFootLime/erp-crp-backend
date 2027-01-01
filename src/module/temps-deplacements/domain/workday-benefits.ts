import { z } from "zod";

export const travelMode = z.enum(["PERSONAL","COMPANY","PUBLIC","BIKE","CARPOOL","NONE"]);
export const periodKind = z.enum([
  "SITE","REMOTE","CLASS","PAID_LEAVE","SICK","ABSENT","RECOVERY","HOLIDAY","HOLIDAY_WORK","OFF",
]);
export const profileSchema = z.object({
  effective_on:z.iso.date(), travel_mode:travelMode, meal_vouchers:z.boolean(),
  expected_version:z.string().uuid().nullable(),
}).strict();
export const noteSchema = z.object({
  date:z.iso.date(), note:z.string().trim().max(2000), expected_version:z.string().uuid().nullable(),
}).strict();
export const choicesSchema = z.object({
  morning:periodKind, afternoon:periodKind,
  travel:travelMode.nullable(), meal_paid:z.boolean(),
  trip_override:z.union([z.literal(0),z.literal(1)]).nullable(),
  ticket_override:z.union([z.literal(0),z.literal(1)]).nullable(),
  profile_version:z.string().uuid().nullable(),
}).strict();
export type DayChoices = z.infer<typeof choicesSchema>;
export type WorkDefaults = Omit<z.infer<typeof profileSchema>,"expected_version"> & {version:string};
export type DayBenefits = {
  choices: DayChoices;
  default_mode: DayChoices["travel"];
  mode: DayChoices["travel"];
  eligible: boolean | null;
  trips: number;
  tickets: number;
  split: boolean;
};

const working = new Set(["SITE","REMOTE","CLASS","HOLIDAY_WORK"]);
const counted = new Set(["PERSONAL","PUBLIC","BIKE"]);
export const workingPeriod = (value:string) => working.has(value);

// Counts for the internal statement only. Never convert a journey into kilometres.
export function recordedProfile(saved:DayBenefits | undefined, day:string): WorkDefaults | null {
  if (!saved?.choices.profile_version || !saved.default_mode || saved.eligible == null) return null;
  return {effective_on:day,version:saved.choices.profile_version,travel_mode:saved.default_mode,meal_vouchers:saved.eligible};
}

// Ranges are local Europe/Paris times. Neither an unclosed punch nor the
// unpaid interval between two shifts can turn a morning into a full day.
export function workedHalves(ranges: readonly {start:string;end:string}[]) {
  let morning = false
  let afternoon = false
  for (const {start,end} of ranges) {
    if (!start || !end || end <= start) continue
    if (start < "12:00") morning = true
    if (end > "12:00") afternoon = true
  }
  return { morning, afternoon }
}

export function dayBenefits(defaults: WorkDefaults | null, worked: number, input?: DayChoices,
  ranges?: readonly {start:string; end:string}[]): DayBenefits {
  const presence = workedHalves(ranges ?? []);
  const choices: DayChoices = input ?? {
    morning:worked > 0 && presence.morning ? "SITE" : "OFF",
    afternoon:worked > 0 && presence.afternoon ? "SITE" : "OFF",
    travel:null, meal_paid:false, trip_override:null, ticket_override:null, profile_version:defaults?.version ?? null,
  };
  const mode = choices.travel ?? defaults?.travel_mode ?? null;
  const onSite = (choices.morning === "SITE" && (!ranges || presence.morning))
    || (choices.afternoon === "SITE" && (!ranges || presence.afternoon));
  const trips = worked > 0 && onSite && mode && counted.has(mode) ? 1 : 0;
  const fullDay = worked > 0 && workingPeriod(choices.morning) && workingPeriod(choices.afternoon)
    && (!ranges || (presence.morning && presence.afternoon));
  const tickets = defaults?.meal_vouchers && !choices.meal_paid && fullDay && choices.ticket_override !== 0 ? 1 : 0;
  return {choices,mode,default_mode:defaults?.travel_mode ?? null,eligible:defaults?.meal_vouchers ?? null,
    trips:choices.trip_override ?? trips,tickets,
    split:choices.morning !== choices.afternoon};
}
