import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { readableGedParentTypes } from "../../ged/services/ged-parent-authorization.service";
import { roleHasGedCapability } from "../../ged/domain/ged-policy";
import type { TraceabilityNodeType } from "../domain/traceability-model";
import { nodeTypeIsVisible, type TraceabilityCapabilitySet } from "../domain/traceability-policy";

const PARENTS = {
  of: "ORDRE_FABRICATION",
  bon_livraison: "BON_LIVRAISON",
  commande: "COMMANDE_CLIENT",
  affaire: "AFFAIRE",
  facture: "FACTURE",
  commande_fournisseur: "COMMANDE_FOURNISSEUR",
  piece_technique: "PIECE_TECHNIQUE",
  piece_version: "PIECE_TECHNIQUE_VERSION",
} as const satisfies Partial<Record<TraceabilityNodeType, string>>;

export type TraceabilityParent = keyof typeof PARENTS;
export type DocumentParents = ReadonlyMap<string, TraceabilityParent>;

/** A grant on the traceability module alone never opens an invoice or a GED
 * record. Join through the same module catalogue as their source screens. */
export async function resolveTraceabilitySources(
  userId: number | undefined, role: string | null | undefined, caps: TraceabilityCapabilitySet,
) {
  const profile = userId ? await resolveAccessProfile(userId) : null;
  const permitted = (key: string) => Boolean(profile && (profile.is_superadmin ||
    profile.modules.some(entry => entry.allowed && entry.module_key === key)));
  const parents = new Map<string, TraceabilityParent>();
  if (profile && permitted("ged") && nodeTypeIsVisible(caps, "document") && roleHasGedCapability(role, "read")) {
    for (const type of Object.keys(PARENTS) as TraceabilityParent[]) {
      if (!nodeTypeIsVisible(caps, type)) continue;
      for (const key of readableGedParentTypes(profile, [PARENTS[type]])) parents.set(key, type);
    }
  }
  return { includeInvoices: permitted("facturation") && nodeTypeIsVisible(caps, "facture"), parents };
}
