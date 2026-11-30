import { createHash } from "node:crypto";

export type DossierOperation = {
  id: string; phase: number; label: string; planned: boolean; status: string;
  setup: number; unit: number; base: number; coefficient: number;
  start: string | null; end: string | null; resource: string | null;
};
export type DossierFacts = {
  id: number; status: string; technicalReadiness: string; technicalHash: string | null;
  revision: string | null; quantity: number; operations: DossierOperation[];
};
/** Intentional: moving a committed slot doesn't change the prepared product. */
export function dossierSourceHash(f: Pick<DossierFacts, "technicalHash" | "revision" | "quantity"> & {
  operations: Array<Pick<DossierOperation, "id" | "phase" | "label" | "setup" | "unit" | "base" | "coefficient">>;
}): string {
  return createHash("sha256").update(JSON.stringify({
    hash:f.technicalHash,revision:f.revision,quantity:f.quantity,
    operations:f.operations.map(o => [o.id,o.phase,o.label,o.setup,o.unit,o.base,o.coefficient]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
  })).digest("hex");
}
export function evaluateDossier(f: DossierFacts, validation?: {source_hash:string;invalidated_at:string|null;invalidation_reason:string|null}|null) {
  const blockers: Array<{code:string;message:string;operationId?:string}> = [];
  if(f.technicalReadiness!=="VALIDATED" || !f.technicalHash || !f.revision)
    blockers.push({code:"TECHNICAL_PREPARATION_REQUIRED",message:"Valider et figer le dossier technique de l’OF."});
  // Completeness precedes planning. A slot is still required by the execution
  // gate, but neither assigning nor withdrawing it changes the prepared product.
  const fingerprint=dossierSourceHash(f);
  const valid=!!validation && !validation.invalidated_at && validation.source_hash===fingerprint && !blockers.length;
  const mayValidate=["BROUILLON","PLANIFIE"].includes(f.status) || (!!validation && ["EN_COURS","EN_PAUSE"].includes(f.status));
  return {status:valid?"COMPLETE" as const:validation?"REVALIDATION_REQUIRED" as const:"INCOMPLETE" as const,
    sourceHash:fingerprint,blockers,canComplete:mayValidate&&!blockers.length,
    invalidationReason:validation?.invalidation_reason ?? null,
    planning:{total:f.operations.length,planned:f.operations.filter(o=>o.planned||["RUNNING","DONE"].includes(o.status)).length},
    loadMinutes:f.operations.reduce((sum,o)=>sum+Math.round((o.setup+o.unit*o.base*f.quantity*o.coefficient)*60),0)};
}
