import { z } from "zod";
import { WORKSTATION_TYPES } from "../../production/domain/workstation-defaults";

// Match the named workshop lathes in each inventory; generated inventory codes differ across databases.
const SIX_HOUR_LATHE = /^(?:HURCO\s+)?(?:HM6|TM6|TMX8I?)(?:\s+01)?$/i;
export const DEFAULT_MACHINE_CAPACITY = 9 * 60;
export const MACHINE_DISPLAY_WINDOW = { startMinute: 7 * 60, endMinute: 19 * 60 };
const PRODUCTION_SHIFTS = [
  { startMinute: 8 * 60, endMinute: 10 * 60 },
  { startMinute: 10 * 60 + 15, endMinute: 12 * 60 },
  { startMinute: 13 * 60 + 30, endMinute: 16 * 60 },
  { startMinute: 16 * 60 + 15, endMinute: 19 * 60 },
];

export function machineProductionShifts(dailyMinutes: number) {
  let remaining = dailyMinutes;
  return PRODUCTION_SHIFTS.flatMap(shift => {
    const minutes = Math.min(remaining, shift.endMinute - shift.startMinute);
    remaining -= minutes;
    return minutes > 0 ? [{ startMinute: shift.startMinute, endMinute: shift.startMinute + minutes }] : [];
  });
}

export function machineWorkingMinutes(code: string, type: string, policy?: { dailyMinutes: number; byMachineCode: Record<string, number> }, name = "") {
  const match = code.trim().toUpperCase();
  return policy?.byMachineCode[match] ?? (type === "TURNING" && (SIX_HOUR_LATHE.test(name.trim()) || SIX_HOUR_LATHE.test(match)) ? 6 * 60 : policy?.dailyMinutes ?? DEFAULT_MACHINE_CAPACITY);
}

export const RESOURCE_WORKING_HOURS_KEY = "planning.resource_working_hours";
export const STANDARD_POSTE_HOURS_TYPES = ["DECOUPE", "CONTROLE", "ASSEMBLAGE", "MONTAGE"] as const;

const workingTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Saisissez une heure au format HH:MM.");
const workingWindow = z.object({ start: workingTime, end: workingTime }).strict()
  .refine(({ start, end }) => start < end, {
    path: ["end"], message: "L’heure de fin doit être postérieure à l’heure de début.",
  });

export const resourceWorkingHoursSchema = z.object({
  machines: workingWindow.optional(),
  machineCapacity: z.object({
    dailyMinutes: z.number().int().min(1).max(DEFAULT_MACHINE_CAPACITY),
    byMachineCode: z.record(z.string().min(1).max(100), z.number().int().min(1).max(DEFAULT_MACHINE_CAPACITY)).default({}),
  }).strict().optional(),
  postes: z.object({
    categories: z.array(z.enum(WORKSTATION_TYPES)).min(1),
    hours: workingWindow,
  }).strict().optional(),
}).strict();

export const updatePosteHoursSchema = z.object({
  expected_updated_at: z.string().nullable(),
  hours: workingWindow,
}).strict();
export type UpdatePosteHours = z.infer<typeof updatePosteHoursSchema>;
