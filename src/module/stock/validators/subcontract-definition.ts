import { z } from "zod";
export const subcontractDefinitionSchema=z.object({
  piece_technique_id:z.string().guid(),
  piece_technique_version_id:z.string().guid(),
  family_label:z.string().trim().min(1).max(200),
  description:z.string().trim().min(1).max(4000),
  material_provider:z.enum(["CRP","SUPPLIER"]),
  lead_time_days:z.number().int().min(0).max(3660).nullable().optional(),
  lead_time_basis:z.enum(["WORKING","CALENDAR"]).nullable().optional(),
  plan_document_version_id:z.string().guid().optional(),
  plan_reference:z.string().trim().max(200).optional(),
  comment:z.string().trim().max(4000).nullable().optional(),
}).strict().refine(value =>
  (value.lead_time_days === undefined && value.lead_time_basis === undefined) ||
  (value.lead_time_days === null && value.lead_time_basis === null) ||
  (value.lead_time_days != null && value.lead_time_basis != null),
  {message:"Précisez le délai et le type de jours ensemble.",path:["lead_time_days"]});
export type SubcontractDefinition = z.infer<typeof subcontractDefinitionSchema>;
