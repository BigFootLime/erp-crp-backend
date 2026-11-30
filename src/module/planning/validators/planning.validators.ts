import { z } from "zod";

const uuid = z.string().guid();

function parseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "y") return true;
  if (v === "false" || v === "0" || v === "no" || v === "n") return false;
  return undefined;
}

const ISO_DATETIME_WITH_TIMEZONE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

export function isValidPlanningDateTime(value: string): boolean {
  const normalized = value.trim();
  if (!ISO_DATETIME_WITH_TIMEZONE.test(normalized)) return false;
  const parseable = normalized.replace(/([+-]\d{2})$/, "$1:00");
  const t = Date.parse(parseable);
  return Number.isFinite(t);
}

export const planningEventKindSchema = z.enum(["OF_OPERATION", "MAINTENANCE", "CUSTOM"]);
export type PlanningEventKindDTO = z.infer<typeof planningEventKindSchema>;

export const planningEventStatusSchema = z.enum(["PLANNED", "IN_PROGRESS", "DONE", "CANCELLED", "BLOCKED"]);
export type PlanningEventStatusDTO = z.infer<typeof planningEventStatusSchema>;

export const planningPrioritySchema = z.enum(["LOW", "NORMAL", "HIGH", "CRITICAL"]);
export type PlanningPriorityDTO = z.infer<typeof planningPrioritySchema>;

export const listPlanningResourcesQuerySchema = z.object({
  include_archived: z.preprocess(parseBoolean, z.boolean().optional()).default(false),
});
export type ListPlanningResourcesQueryDTO = z.infer<typeof listPlanningResourcesQuerySchema>;

const dateTimeString = z
  .string()
  .trim()
  .min(1)
  .refine(
    isValidPlanningDateTime,
    "Invalid datetime: expected ISO-8601 with timezone offset (for example 2026-07-23T08:00:00+02:00 or 2026-07-23T06:00:00Z)"
  );

export const listPlanningEventsQuerySchema = z
  .object({
    from: dateTimeString,
    to: dateTimeString,
    machine_id: uuid.optional(),
    poste_id: uuid.optional(),
    of_id: z.coerce.number().int().positive().optional(),
    of_operation_id: uuid.optional(),
    kind: planningEventKindSchema.optional(),
    status: planningEventStatusSchema.optional(),
    priority: planningPrioritySchema.optional(),
    include_archived: z.preprocess(parseBoolean, z.boolean().optional()).default(false),
    limit: z.coerce.number().int().min(1).max(5000).optional().default(2000),
    offset: z.coerce.number().int().min(0).optional().default(0),
  })
  .superRefine((v, ctx) => {
    const from = Date.parse(v.from);
    const to = Date.parse(v.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    if (from >= to) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "'from' must be < 'to'", path: ["to"] });
    }
    if (v.machine_id && v.poste_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either machine_id or poste_id (not both)",
        path: ["poste_id"],
      });
    }
  });

export type ListPlanningEventsQueryDTO = z.infer<typeof listPlanningEventsQuerySchema>;

export const planningEventIdParamSchema = z.object({
  params: z.object({ id: uuid }),
});

export const planningEventDocumentIdParamSchema = z.object({
  params: z.object({ id: uuid, docId: uuid }),
});

export const createPlanningEventSchema = z
  .object({
    body: z
      .object({
        kind: planningEventKindSchema.optional().default("OF_OPERATION"),
        status: planningEventStatusSchema.optional().default("PLANNED"),
        priority: planningPrioritySchema.optional().default("NORMAL"),

        of_id: z.coerce.number().int().positive().optional().nullable(),
        of_operation_id: uuid.optional().nullable(),

        machine_id: uuid.optional().nullable(),
        poste_id: uuid.optional().nullable(),
        operator_id: z.coerce.number().int().positive().optional().nullable(),

        title: z.string().trim().min(1).max(500).optional(),
        description: z.string().trim().min(1).optional().nullable(),

        start_ts: dateTimeString,
        end_ts: dateTimeString,
        allow_overlap: z.boolean().optional().default(false),
      })
      .strict()
      .superRefine((v, ctx) => {
        if (v.machine_id && v.poste_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either machine_id or poste_id (not both)",
            path: ["poste_id"],
          });
        }
        if (!v.machine_id && !v.poste_id && !v.of_operation_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "machine_id or poste_id is required (or provide of_operation_id to derive resource)",
            path: ["machine_id"],
          });
        }
        const start = Date.parse(v.start_ts);
        const end = Date.parse(v.end_ts);
        if (Number.isFinite(start) && Number.isFinite(end) && start >= end) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "start_ts must be < end_ts", path: ["end_ts"] });
        }
      }),
  });

export type CreatePlanningEventBodyDTO = z.infer<typeof createPlanningEventSchema>["body"];

export const autoPlanPlanningSchema = z
  .object({
    body: z
      .object({
        of_ids: z.array(z.coerce.number().int().positive()).min(1).max(50),
        start_ts: dateTimeString.optional(),
        step_minutes: z.coerce.number().int().min(1).max(120).optional().default(15),
        skip_planned: z.boolean().optional().default(true),
        include_done: z.boolean().optional().default(false),
        fallback_resource: z
          .object({
            resource_type: z.enum(["POSTE", "MACHINE"]),
            resource_id: uuid,
          })
          .strict()
          .optional()
          .nullable(),
      })
      .strict(),
  })
  .strict();

export type AutoPlanPlanningBodyDTO = z.infer<typeof autoPlanPlanningSchema>["body"];

export const patchPlanningEventSchema = z
  .object({
    body: z
      .object({
        patch: z
          .object({
            kind: planningEventKindSchema.optional(),
            status: planningEventStatusSchema.optional(),
            priority: planningPrioritySchema.optional(),
            of_id: z.coerce.number().int().positive().optional().nullable(),
            of_operation_id: uuid.optional().nullable(),
            machine_id: uuid.optional().nullable(),
            poste_id: uuid.optional().nullable(),
            operator_id: z.coerce.number().int().positive().optional().nullable(),
            title: z.string().trim().min(1).max(500).optional(),
            description: z.string().trim().min(1).optional().nullable(),
            start_ts: dateTimeString.optional(),
            end_ts: dateTimeString.optional(),
            allow_overlap: z.boolean().optional(),
            expected_updated_at: dateTimeString.optional(),
          })
          .strict(),
      })
      .superRefine((v, ctx) => {
        const p = v.patch;
        if (p.machine_id !== undefined && p.poste_id !== undefined && p.machine_id && p.poste_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either machine_id or poste_id (not both)",
            path: ["patch", "poste_id"],
          });
        }
        if (p.start_ts !== undefined && p.end_ts !== undefined) {
          const start = Date.parse(p.start_ts);
          const end = Date.parse(p.end_ts);
          if (Number.isFinite(start) && Number.isFinite(end) && start >= end) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "start_ts must be < end_ts",
              path: ["patch", "end_ts"],
            });
          }
        }
      }),
  });

export type PatchPlanningEventBodyDTO = z.infer<typeof patchPlanningEventSchema>["body"]["patch"];

export const createPlanningEventCommentSchema = z.object({
  body: z
    .object({
      body: z.string().trim().min(1).max(4000),
    })
    .strict(),
});

export type CreatePlanningEventCommentBodyDTO = z.infer<typeof createPlanningEventCommentSchema>["body"];

export const validatePlanningForArSchema = z
  .object({
    body: z
      .object({
        event_ids: z.array(uuid).min(1).max(200).optional(),
        commande_ids: z.array(z.coerce.number().int().positive()).min(1).max(200).optional(),
        of_ids: z.array(z.number().int().positive()).min(1).max(200).optional(),
        expected_planning_revision: z.string().regex(/^\d+$/).optional(),
        from: dateTimeString.optional(),
        to: dateTimeString.optional(),
        commentaire: z.string().trim().max(4000).optional().nullable(),
      })
      .strict()
      .superRefine((v, ctx) => {
        const hasEventIds = Array.isArray(v.event_ids) && v.event_ids.length > 0;
        const hasCommandeIds = Array.isArray(v.commande_ids) && v.commande_ids.length > 0;
        const hasRange = Boolean(v.from && v.to);

        if (Boolean(v.of_ids) !== Boolean(v.expected_planning_revision)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["of_ids"], message: "La sélection d’OF exige la révision du planning." });
        }
        if (v.of_ids && (hasEventIds || hasCommandeIds || v.from || v.to)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["of_ids"], message: "Confirmez une seule sélection à la fois." });
        }
        if (!v.of_ids && !hasEventIds && !hasCommandeIds && !hasRange) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide event_ids, commande_ids, or from/to",
            path: ["event_ids"],
          });
        }

        if ((v.from && !v.to) || (!v.from && v.to)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "from and to must be provided together",
            path: v.from ? ["to"] : ["from"],
          });
        }

        if (v.from && v.to) {
          const from = Date.parse(v.from);
          const to = Date.parse(v.to);
          if (Number.isFinite(from) && Number.isFinite(to) && from >= to) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "'from' must be < 'to'", path: ["to"] });
          }
        }
      }),
  })
  .strict();

export type ValidatePlanningForArBodyDTO = z.infer<typeof validatePlanningForArSchema>["body"];
