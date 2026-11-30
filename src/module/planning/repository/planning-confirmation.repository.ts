import type { PoolClient } from "pg";
import { readOfDossierTx } from "../../production/repository/of-dossier.repository";

export type PlanningConfirmation =
  | { kind: "CONFIRMED" | "ALREADY_CONFIRMED" }
  | { kind: "BLOCKED"; reason: "OF_INACTIVE" | "DOSSIER_INCOMPLETE" | "OPERATIONS_NOT_FULLY_PLANNED"; missingPhases: number[] };

/** The caller locks the planning revision, then the related order before confirming its OFs. */
export async function confirmOfScheduleTx(tx: PoolClient, ofId: number, actorId: number): Promise<PlanningConfirmation> {
  const locked = await tx.query<{ status: string }>(
    "SELECT statut::text AS status FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",
    [ofId],
  );
  const status = locked.rows[0]?.status;
  if (!status || !["BROUILLON", "PLANIFIE", "EN_COURS", "EN_PAUSE"].includes(status)) {
    return { kind: "BLOCKED", reason: "OF_INACTIVE", missingPhases: [] };
  }

  const dossier = await readOfDossierTx(tx, ofId);
  if (dossier.status !== "COMPLETE") {
    return { kind: "BLOCKED", reason: "DOSSIER_INCOMPLETE", missingPhases: [] };
  }

  const operations = dossier.operations.filter(operation => operation.status !== "CANCELLED");
  const missingPhases = operations.filter(operation => {
    if (operation.status === "DONE" || operation.status === "RUNNING") return false;
    return !operation.planned || !operation.start || !operation.end || !(Date.parse(operation.end) > Date.parse(operation.start));
  })
    .map(operation => operation.phase);
  if (!operations.length || missingPhases.length) {
    return { kind: "BLOCKED", reason: "OPERATIONS_NOT_FULLY_PLANNED", missingPhases };
  }

  if (status !== "BROUILLON") return { kind: "ALREADY_CONFIRMED" };
  await tx.query(`UPDATE public.ordres_fabrication
    SET statut='PLANIFIE',updated_at=clock_timestamp(),updated_by=$2::int WHERE id=$1`, [ofId, actorId]);
  return { kind: "CONFIRMED" };
}
