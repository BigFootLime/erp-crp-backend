import { subcontractOperationSql } from "../../subcontract/subcontract-operation.sql"

// Alias p = segment à reprendre. Une ancienne tablette pouvait envoyer START
// après une PAUSE : dans ce cas le nouveau temps n'a pas de previous_segment_id.
// Un autre OF, un autre opérateur ou une autre phase ne solde pas cette pause.
export const resumablePauseSql = `
  p.status = 'DONE' AND p.validated_at IS NULL AND p.end_ts IS NOT NULL
  AND (SELECT e.event_type FROM public.production_pointage_events e
       WHERE e.pointage_id = p.id ORDER BY e.created_at DESC, e.id DESC LIMIT 1) = 'PAUSE'
  AND NOT EXISTS (
    SELECT 1 FROM public.production_pointages successor
    WHERE successor.previous_segment_id = p.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.production_pointages later
    WHERE later.operator_user_id = p.operator_user_id
      AND later.operation_id = p.operation_id AND later.of_id = p.of_id
      AND later.id <> p.id AND later.status IN ('RUNNING', 'DONE')
      AND later.start_ts >= p.end_ts
  )
  AND EXISTS (
    SELECT 1 FROM public.of_operations op
    JOIN public.ordres_fabrication o ON o.id = op.of_id
    WHERE op.id = p.operation_id AND o.id = p.of_id
      AND o.statut IN ('EN_COURS', 'EN_PAUSE')
      AND op.status::text NOT IN ('DONE', 'CANCELLED', 'BLOCKED')
      AND NOT ${subcontractOperationSql("op", "o")}
  )`
