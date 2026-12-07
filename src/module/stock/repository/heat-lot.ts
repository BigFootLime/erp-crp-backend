import type { PoolClient } from 'pg'
import { requireTraceability } from '../validators/traceability'

export async function lotProperties(
  tx: PoolClient, articleId: string, category: string, owner: string | null,
  physicalCode: string, input: Parameters<typeof requireTraceability>[0],
) {
  const material = category.toLowerCase() === 'matiere'
  if (!material && category.toLowerCase() !== 'traitement') return {}
  const traceability = requireTraceability(input, material)
  const heat = traceability.heat_number?.trim()
  if (!material || !heat) return { traceability, crp_lot_code: physicalCode }

  // The first reception wins even when two operators confirm concurrently.
  const result = await tx.query<{crp_lot_code:string}>(`
    INSERT INTO public.material_heat_lot AS registered(article_id,owner_key,heat_key,crp_lot_code)
    VALUES ($1::uuid,COALESCE($2,''),upper(btrim($3)),$4)
    ON CONFLICT (article_id,owner_key,heat_key)
    DO UPDATE SET crp_lot_code=registered.crp_lot_code
    RETURNING crp_lot_code`, [articleId, owner, heat, physicalCode])
  return { traceability, crp_lot_code: result.rows[0].crp_lot_code }
}
