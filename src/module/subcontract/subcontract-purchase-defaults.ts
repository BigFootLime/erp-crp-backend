import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";

export type PlanIdentity = { pieceCode: string; indice: string; versionPlan: string | null };

export function subcontractPlanReference(technical: PlanIdentity, requested?: string, prior?: string | null) {
  const reference = requested?.trim() || prior?.trim() || technical.versionPlan?.trim()
    || (technical.pieceCode.trim() && technical.indice.trim()
      ? `PLAN-ST-${technical.pieceCode.trim()}-${technical.indice.trim()}` : "");
  if (!reference || reference.length > 200) {
    throw new HttpError(422, "SUBCONTRACT_PLAN_REFERENCE_INVALID", "Renseignez une référence de plan de 1 à 200 caractères.");
  }
  return reference;
}

/** Only new orders inherit instructions. Never change a saved purchase order. */
export async function subcontractInstructionsTx(
  tx: Pick<PoolClient, "query">, articleIds: string[], existing?: string | null,
) {
  if (!articleIds.length) return existing ?? null;
  const { rows } = await tx.query<{ code:string; comment:string }>(
    `SELECT a.code,d.comment FROM public.article_subcontract_definition d
     JOIN public.articles a ON a.id=d.article_id
     WHERE d.article_id=ANY($1::uuid[]) AND NULLIF(btrim(d.comment),'') IS NOT NULL
     ORDER BY array_position($1::uuid[],d.article_id)`, [articleIds],
  );
  let result = existing?.trim() ?? "";
  for (const row of rows) {
    const instruction = `${row.code} : ${row.comment.trim()}`;
    if (!("\n" + result + "\n").includes("\n" + instruction + "\n")) {
      result = result ? result + "\n" + instruction : instruction;
    }
  }
  if (result.length > 4000) {
    throw new HttpError(422, "SUBCONTRACT_INSTRUCTIONS_TOO_LONG",
      "Les instructions et commentaires des articles dépassent 4 000 caractères. Réduisez-les avant de créer la commande.");
  }
  return result || null;
}
