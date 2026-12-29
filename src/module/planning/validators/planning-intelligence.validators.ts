import { isReservedPlanningClientColor } from "../domain/planning-client-color-policy";
import { z } from "zod";

import { isValidPlanningDateTime } from "./planning.validators";

const dateTime = z.string().trim().refine(isValidPlanningDateTime, "Expected an ISO-8601 datetime with timezone");
const uuid = z.string().guid();
const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/).transform((value) => value.toUpperCase());
const ianaTimezone = z.string().trim().min(1).max(80).refine((value) => {
  try {
    new Intl.DateTimeFormat("fr-FR", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}, "Unknown IANA timezone");

function civilTime(ms: number, timeZone: string) {
  const local = new Intl.DateTimeFormat("en-CA", { timeZone, year:"numeric", month:"2-digit",
    day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" }).formatToParts(ms);
  const number = (name: string) => Number(local.find(part => part.type === name)?.value);
  return Date.UTC(number("year"), number("month")-1, number("day"), number("hour"), number("minute"), number("second"), new Date(ms).getUTCMilliseconds());
}

export const planningIntelligenceQuerySchema = z
  .object({
    from: dateTime,
    to: dateTime,
    timezone: ianaTimezone.optional().default("Europe/Paris"),
    workshop_zone: z.string().trim().min(1).max(100).optional(),
    machine_id: uuid.optional(),
    aged_wip_days: z.coerce.number().int().min(1).max(365).optional().default(7),
  })
  .strict()
  .superRefine((value, ctx) => {
    const from = Date.parse(value.from);
    const to = Date.parse(value.to);
    if (from >= to) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "'from' must be before 'to'" });
      return;
    }
    // Thirteen calendar weeks can include an extra hour in the autumn.
    if (!Number.isFinite(from) || !Number.isFinite(to) || !ianaTimezone.safeParse(value.timezone).success) return;
    if (civilTime(to, value.timezone) - civilTime(from, value.timezone) > 13 * 7 * 24 * 60 * 60 * 1000) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "Period is limited to 13 weeks" });
    }
  });

export type PlanningIntelligenceQueryDTO = z.infer<typeof planningIntelligenceQuerySchema>;

const colorMap = z.record(z.string().trim().min(1).max(160), hexColor).superRefine((value, ctx) => {
  if (Object.keys(value).length > 200) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "At most 200 color overrides are allowed" });
  }
});

export const planningPreferencesBodySchema = z
  .object({
    body: z
      .object({
        timezone: ianaTimezone,
        horizon_weeks: z.number().int().min(1).max(13),
        view_mode: z.enum(["DAY", "WEEK", "MONTH", "YEAR"]),
        show_weekends: z.boolean(),
        machine_ids: z.array(uuid).max(100),
        status_colors: colorMap,
        client_color_overrides: colorMap.superRefine((colors, ctx) => {
          for (const [key, color] of Object.entries(colors)) if (isReservedPlanningClientColor(color))
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "Le rouge est réservé aux problèmes du planning." });
        }),
        expected_updated_at: dateTime.optional().nullable(),
      })
      .strict(),
  })
  .strict();

export type PlanningPreferencesBodyDTO = z.infer<typeof planningPreferencesBodySchema>["body"];
