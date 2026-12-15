import { sourceHash } from "./preparation-rules";

type Definition = {
  version: { statut: string } | null;
  gamme: { statut: string } | null;
  symmetric_finishing?: unknown;
};

type SheetContext = {
  of: { id: number; quantite_lancee: number };
  sources: Definition;
  decisions: unknown;
  rules_version: number;
};

export type InspectionBeforePublication = SheetContext & {
  sheet: { id: string; state: string } | null;
  sheet_hash: string;
  inspection_conflict: boolean;
};

export type InspectionPublication = {
  id: string;
  issued_hash: string;
  published_hash: string;
};

function without(record: object, keys: string[]) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

// Used exclusively to compare two locked reads bracketing publishVersionTx
// and publishGammeTx. All other changes, including dates of effect, plan,
// tolerances, document versions, operations and quantity, remain significant.
function content(context: SheetContext) {
  const { version, gamme, symmetric_finishing: _finishing, ...definition } = context.sources;
  const revision = without(version ?? {}, [
    "statut", "is_current", "updated_at", "valide_par", "date_validation",
    "date_application", "commentaire_validation", "document_requirements_frozen_at",
  ]);
  if (revision.document_requirements_policy == null) revision.document_requirements_policy = "NONE";
  return sourceHash({
    of: context.of.id, quantity: context.of.quantite_lancee,
    rules: context.rules_version, decisions: context.decisions, definition, revision,
    routing: without(gamme ?? {}, ["statut", "is_current", "updated_at", "updated_by"]),
  });
}

export function linkPublishedInspection(
  prior: InspectionBeforePublication | undefined,
  published: SheetContext,
  publishedHash: string,
): InspectionPublication | null {
  if (!prior || prior.inspection_conflict || prior.sheet?.state !== "READY" ||
      !prior.sources.version || !prior.sources.gamme || prior.sheet_hash === publishedHash ||
      published.sources.version?.statut !== "APPLICABLE" || published.sources.gamme?.statut !== "APPLICABLE") return null;
  if (prior.sources.version.statut === "APPLICABLE" && prior.sources.gamme.statut === "APPLICABLE") return null;
  if (content(prior) !== content(published)) return null;
  return { id: prior.sheet.id, issued_hash: prior.sheet_hash, published_hash: publishedHash };
}
