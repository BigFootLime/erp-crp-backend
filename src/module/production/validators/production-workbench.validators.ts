import { z } from "zod";
const uuid = z.string().guid();
export const preplanCorrectionSchema = z.object({
  expected_updated_at: z.string().min(1).refine(value => Number.isFinite(Date.parse(value)), 'Date de préparation invalide.'),
  snapshot_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  version_id: uuid,
  reason: z.string().trim().min(3).max(500),
}).strict();
export const manualPosteSchema = z.object({
  expected_updated_at: z.string().min(1), operation_id: uuid, version_id: uuid,
  poste_id: uuid,
}).strict();
const reason = z.string().trim().min(3).max(2000);
export const operationProgrammingSchema = z.object({
  expected_updated_at: z.string().min(1), operation_id: uuid,
  operation_hash: z.string().regex(/^[a-f0-9]{64}$/),
  estimated_hours: z.number().finite().min(0).max(10000),
  mode: z.enum(['REQUIRED','NOT_REQUIRED']).optional(),
  reason: z.string().trim().min(3).max(2000).optional(),
}).strict().superRefine((v,ctx)=>{
  if(v.mode === 'NOT_REQUIRED' ? !v.reason : v.estimated_hours <= 0)
    ctx.addIssue({code:'custom',path:[v.mode === 'NOT_REQUIRED'?'reason':'estimated_hours'],message:'Confirmez l’absence de programmation ou indiquez un temps positif.'});
});
export const worklistQuerySchema = z.object({
  q: z.string().trim().max(200).default(""),
  queue: z
    .enum([
      "ALL",
      "OVERDUE",
      "PREPARATION",
      "REVIEW",
      "READY",
      "MATERIAL_TO_SUPPLY",
      "MATERIAL_WAITING",
      "PLANNED",
      "RUNNING",
      "COVERED",
    ])
    .default("ALL"),
  kind: z
    .enum(["ALL", "ROOT", "CHILD", "ASSEMBLY", "CONSOLIDATION"])
    .default("ALL"),
  client_id: z.string().max(3).optional(),
  piece_technique_id: uuid.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type WorklistQuery = z.infer<typeof worklistQuerySchema>;
const requirement = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("REQUIRED") }).strict(),
  z.object({ mode: z.literal("NOT_REQUIRED"), reason }).strict(),
]);
export const preparationDecisionsSchema = z
  .object({
    part_variant: z.string().trim().max(160).nullable().optional(),
    material: requirement.optional(),
    treatment: requirement.optional(),
    subcontract: requirement.optional(),
    manufacturing_plan_required: z.boolean().optional(),
    programming: z
      .discriminatedUnion("mode", [
        z.object({ mode: z.literal("NONE"), reason }).strict(),
        z
          .object({
            mode: z.literal("EXISTING"),
            reference: z.string().trim().min(1).max(200),
          })
          .strict(),
        z
          .object({
            mode: z.literal("TASK"),
            task_id: uuid,
            estimated_hours: z.number().positive().max(10000),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();
export const savePreparationDecisionsSchema = z
  .object({
    expected_updated_at: z.string().min(1),
    version_id: uuid,
    expected_version: z.number().int().min(0),
    decisions: preparationDecisionsSchema,
  })
  .strict();
export const preparationVersionSchema = z
  .object({ expected_updated_at: z.string().min(1), version_id: uuid, version_selection_mode: z.enum(["AUTO", "MANUAL"]).optional() })
  .strict();
export const preparationReviewSchema = z
  .object({
    expected_updated_at: z.string().min(1),
    source_hash: z.string().length(64),
    reason,
  })
  .strict();
export const consolidationSchema = z
  .object({
    sources: z
      .array(
        z
          .object({
            of_id: z.number().int().positive(),
            expected_updated_at: z.string().min(1),
          })
          .strict(),
      )
      .min(2)
      .max(100),
    surplus_quantity: z
      .number()
      .min(0)
      .max(1000000)
      .multipleOf(0.001)
      .default(0),
    producer_of_id: z.number().int().positive().optional(),
    reason,
  })
  .strict()
  .superRefine((v, c) => {
    if (v.producer_of_id && (v.surplus_quantity !== 0 || v.sources.length !== 2 || !v.sources.some(s=>s.of_id===v.producer_of_id))) {
      c.addIssue({code:'custom',path:['producer_of_id'],message:'Sélectionnez un OF planifié et un OF à couvrir, sans nouvelle quantité à lancer.'});
    }
    if (new Set(v.sources.map((s) => s.of_id)).size !== v.sources.length)
      c.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sources"],
        message: "Un OF ne peut apparaître deux fois.",
      });
  });
export const createConsolidationSchema = z
  .object({
    request: consolidationSchema,
    idempotency_key: uuid,
    preview_hash: z.string().length(64),
  })
  .strict();
export const dissolveConsolidationSchema = z
  .object({ expected_updated_at: z.string().min(1), reason })
  .strict();
export type ConsolidationRequest = z.infer<typeof consolidationSchema>;
export const programmingTaskSchema = z
  .object({
    decisions: preparationDecisionsSchema
      .omit({ programming: true })
      .optional(),
    expected_profile_version: z.number().int().min(0).optional(),
    expected_updated_at: z.string().min(1),
    expected_task_updated_at: z.string().optional(),
    assignee_id: z.number().int().positive(),
    estimated_hours: z.number().finite().min(0.0005).max(10000),
    study_hours: z.number().finite().min(0).max(10000).optional(),
    status: z.enum(["TODO", "DONE"]),
    progress_percent: z.union([z.literal(0),z.literal(25),z.literal(50),z.literal(75),z.literal(100)]).optional(),
    program_reference: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(x => x.study_hours === undefined || x.study_hours <= x.estimated_hours, {
    path: ["study_hours"],
    message: "Le temps d’étude ne peut pas dépasser la charge totale.",
  })
  .refine((x) => x.status !== "DONE" || Boolean(x.program_reference), {
    path: ["program_reference"],
    message: "La référence du programme réalisé est requise.",
  }).refine(x=>x.progress_percent===undefined || (x.status==='DONE')===(x.progress_percent===100),{path:['progress_percent'],message:'100 % exige un programme réalisé et référencé.'});
export const importPurchasesSchema = z
  .object({
    expected_updated_at: z.string().min(1),
    source_version_id: uuid.nullable(),
  })
  .strict();
export const indexRefusalSchema = z.object({
  disposition: z.literal("REFUSAL"),
  expected_updated_at: z.string().min(1),
  source_hash: z.string().length(64),
  version_id: uuid,
  reason: z.string().trim().min(3).max(300),
  idempotency_key: uuid,
  destinations: z.array(z.object({warehouse_id: uuid, emplacement_id: z.number().int().positive().safe()}).strict()).min(1).max(100),
  batches: z.array(z.object({id:uuid,quantity:z.number().int().positive().safe()}).strict()).min(1).max(250),
}).strict();
export const indexActionSchema = z.discriminatedUnion("disposition", [
  indexRefusalSchema,
  indexRefusalSchema.omit({destinations:true}).extend({
    disposition:z.literal("INDEX_REWORK"),visa:z.literal(true),minutes:z.number().int().min(1).max(525600),
    routing_hash:z.string().length(64),
  }).strict(),
  indexRefusalSchema.omit({destinations:true}).extend({disposition:z.literal("DIRECT"),visa:z.literal(true)}).strict()
]);
export type IndexRefusal = z.infer<typeof indexActionSchema>;

export const stockReuseSchema = z
  .object({
    expected_updated_at: z.string().min(1),
    source_hash: z.string().length(64),
    lot_id: uuid,
    stock_batch_id: uuid,
    quantity: z.number().positive().multipleOf(0.001),
    disposition: z.enum(["REUSE", "REWORK"]),
    justification: reason,
    approval_reference: reason,
    idempotency_key: uuid,
  })
  .strict();
