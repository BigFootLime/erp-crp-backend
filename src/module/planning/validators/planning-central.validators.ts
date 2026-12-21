import { z } from "zod";
const instant = z.string().datetime({ offset: true });
export const centralObservationsSchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  resource_id: z.string().regex(/^(machine|poste):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .transform(value=>value.toLowerCase()).optional(),
}).strict();
export const centralWindowSchema = z.object({
  from: instant, to: instant, cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(250),
  of_id: z.coerce.number().int().positive().optional(), search: z.string().trim().max(100).optional(),
  resource_id: z.string().max(100).optional(),
  client_id: z.string().trim().min(1).max(100).optional(),
  placement: z.enum(['all','placed','backlog','board']).optional(),
  snapshot_revision: z.string().regex(/^\d+$/).optional(),
  include_coverage: z.enum(['true','false']).optional().transform(v=>v!=='false'),
}).refine(q => Date.parse(q.to) > Date.parse(q.from) && Date.parse(q.to) - Date.parse(q.from) <= 367 * 86400000,
  { message: "La fenêtre doit couvrir entre un instant et douze mois." });
export const centralSimulationSchema = z.object({
  preserveCommitted:z.boolean().optional(),
  limitToRequestedTasks:z.literal(true).optional(),
  manualPlacement:z.literal(true).optional(),
  revision: z.string().regex(/^\d+$/), from: instant, to: instant,
  urgency: z.object({client_id:z.string().trim().min(1).max(100),promise_event_id:z.string().guid()}).strict().optional(),
  changes: z.array(z.object({ taskId: z.string().min(1).max(100), expectedVersion: z.string().min(1).max(200),
    earliestStart: instant, resourceIds: z.array(z.string().min(1).max(100)).min(1).max(4).optional(), autoAssign: z.boolean().optional(),
    rescheduleCommitted: z.literal(true).optional(),
  }).refine(change => !change.autoAssign || !change.resourceIds, { message: "Choisissez une affectation automatique ou une ressource explicite." })).min(1).max(100),
}).refine(q => Date.parse(q.to) > Date.parse(q.from) && Date.parse(q.to) - Date.parse(q.from) <= 367 * 86400000,
  { message: "Fenêtre de simulation invalide." })
  .refine(q => !q.limitToRequestedTasks || q.preserveCommitted, { message: "Une simulation ciblée doit conserver les engagements." })
  .refine(q => !q.manualPlacement || q.limitToRequestedTasks && q.changes.every(change => !change.autoAssign), { message: "Le placement manuel doit cibler uniquement les opérations sélectionnées." })
  .refine(q => new Set(q.changes.map(c => c.taskId)).size === q.changes.length, { message: "Une opération ne peut être déplacée deux fois." });
export const centralApplySchema = z.object({ revision: z.string().regex(/^\d+$/) });
export const centralUnplanSchema = z.object({
  revision: z.string().regex(/^\d+$/), from: instant, to: instant,
  tasks: z.array(z.object({ id: z.string().min(1).max(100), expectedVersion: z.string().min(1).max(200) })).min(1).max(100),
}).refine(q => Date.parse(q.to) > Date.parse(q.from) && Date.parse(q.to)-Date.parse(q.from) <= 367*86400000,
  { message: "Fenêtre de déplanification invalide." })
  .refine(q => new Set(q.tasks.map(t => t.id)).size === q.tasks.length, { message: "Une opération ne peut être retirée deux fois." });
export type CentralUnplanInput = z.infer<typeof centralUnplanSchema>;
export const centralTaskConfigSchema = z.object({
  expectedVersion: z.string().min(1).max(200),
  envelopeMinutes: z.number().min(0).max(1000000).nullable().optional(),
  earliestStart: instant.nullable().optional(), locked: z.boolean().optional(),
  blockers: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  configurationKey: z.string().max(160).optional(),
});
export type CentralWindow = z.infer<typeof centralWindowSchema>;
export type CentralSimulationInput = z.infer<typeof centralSimulationSchema>;

/** Whole-window analytical preview. Application remains the versioned, bounded simulation/apply protocol. */
export const centralPreviewSchema = z.object({
  from: instant, to: instant, revision: z.string().regex(/^\d+$/),
  search: z.string().trim().max(100).optional(), resource_id: z.string().max(100).optional(),
  earliestStart: instant, autoAssign: z.boolean().default(false),
}).strict().refine(q=>Date.parse(q.to)>Date.parse(q.from)&&Date.parse(q.to)-Date.parse(q.from)<=367*86400000,
  {message:'Fenêtre de simulation invalide.'});
export type CentralPreviewInput = z.infer<typeof centralPreviewSchema>;
