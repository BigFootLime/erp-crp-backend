import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { HttpError } from "../../../utils/httpError";
import { repoInternalListDocumentParentLinks, repoInternalParentLinkExists } from "../repository/ged.repository";
import { repoResolveRevisionBusinessParent } from "../repository/ged-revision-links.repository";

type ParentIdentity = "text" | "integer" | "uuid" | "integer-or-uuid";
type ParentPolicy = Readonly<{ moduleKey: string; canonicalType: string; identity: ParentIdentity; superadminOnly?: true }>;

// GED links are free-text for historical compatibility. Delivery is not: only
// these explicitly reviewed parent shapes can authorize private bytes. Each
// alias resolves to the exact canonical parent that is revalidated in SQL.
const PARENT_POLICIES: Readonly<Record<string, ParentPolicy>> = {
  CUTOVER_ROW: { moduleKey: "data-cutover", canonicalType: "CUTOVER_ROW", identity: "uuid", superadminOnly: true },
  METROLOGIE_EQUIPEMENT: { moduleKey: "metrologie", canonicalType: "METROLOGIE_EQUIPEMENT", identity: "uuid" },
  CLIENT: { moduleKey: "clients", canonicalType: "CLIENT", identity: "text" },
  CONTRAT_CLIENT: { moduleKey: "clients", canonicalType: "CONTRAT_CLIENT", identity: "uuid" },
  FOURNISSEUR: { moduleKey: "fournisseurs", canonicalType: "FOURNISSEUR", identity: "uuid" },
  DEVIS: { moduleKey: "devis", canonicalType: "DEVIS", identity: "integer" },
  FACTURE: { moduleKey: "facturation", canonicalType: "FACTURE", identity: "integer-or-uuid" },
  PROFORMA: { moduleKey: "facturation", canonicalType: "PROFORMA", identity: "uuid" },
  SUPPLIER_INVOICE: { moduleKey: "facturation", canonicalType: "SUPPLIER_INVOICE", identity: "uuid" },
  AVOIR: { moduleKey: "facturation", canonicalType: "AVOIR", identity: "integer-or-uuid" },
  BON_LIVRAISON: { moduleKey: "livraisons", canonicalType: "BON_LIVRAISON", identity: "uuid" },
  LIVRAISON: { moduleKey: "livraisons", canonicalType: "BON_LIVRAISON", identity: "uuid" },
  COMMANDE_CLIENT: { moduleKey: "commandes-clients", canonicalType: "COMMANDE_CLIENT", identity: "integer" },
  "COMMANDE-CLIENT": { moduleKey: "commandes-clients", canonicalType: "COMMANDE_CLIENT", identity: "integer" },
  COMMANDE_FOURNISSEUR: { moduleKey: "commandes-fournisseurs", canonicalType: "COMMANDE_FOURNISSEUR", identity: "uuid" },
  "COMMANDE-FOURNISSEUR": { moduleKey: "commandes-fournisseurs", canonicalType: "COMMANDE_FOURNISSEUR", identity: "uuid" },
  AFFAIRE: { moduleKey: "affaires", canonicalType: "AFFAIRE", identity: "integer" },
  ORDRE_FABRICATION: { moduleKey: "production", canonicalType: "ORDRE_FABRICATION", identity: "integer" },
  "ORDRE-FABRICATION": { moduleKey: "production", canonicalType: "ORDRE_FABRICATION", identity: "integer" },
  OF: { moduleKey: "production", canonicalType: "ORDRE_FABRICATION", identity: "integer" },
  PIECE_TECHNIQUE: { moduleKey: "pieces-techniques", canonicalType: "PIECE_TECHNIQUE", identity: "uuid" },
  "PIECE-TECHNIQUE": { moduleKey: "pieces-techniques", canonicalType: "PIECE_TECHNIQUE", identity: "uuid" },
  PIECE_TECHNIQUE_VERSION: { moduleKey: "pieces-techniques", canonicalType: "PIECE_TECHNIQUE_VERSION", identity: "uuid" },
  GAMME: { moduleKey: "pieces-techniques", canonicalType: "GAMME", identity: "uuid" },
  ARTICLE: { moduleKey: "stock", canonicalType: "STOCK_ARTICLE", identity: "uuid" },
  STOCK_ARTICLE: { moduleKey: "stock", canonicalType: "STOCK_ARTICLE", identity: "uuid" },
  "STOCK-ARTICLE": { moduleKey: "stock", canonicalType: "STOCK_ARTICLE", identity: "uuid" },
  OUTIL: { moduleKey: "outillage", canonicalType: "OUTIL", identity: "integer" },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTEGER = /^\d+$/;

function opaqueNotFound(): never {
  // Identical for absent, unlinked, ambiguous, stale and foreign documents.
  throw new HttpError(404, "GED_VERSION_NOT_FOUND", "Version introuvable.");
}

function policyFor(entityType: string): ParentPolicy | null {
  return PARENT_POLICIES[entityType.trim().toUpperCase()] ?? null;
}

export function readableGedParentTypes(profile: NonNullable<Awaited<ReturnType<typeof resolveAccessProfile>>>, canonicalTypes?: readonly string[]): string[] {
  const allowedModules = new Set(profile.modules.filter(entry => entry.allowed).map(entry => entry.module_key));
  return Object.entries(PARENT_POLICIES)
    .filter(([, policy]) => (!canonicalTypes || canonicalTypes.includes(policy.canonicalType)) &&
      (profile.is_superadmin || (!policy.superadminOnly && allowedModules.has(policy.moduleKey))))
    .map(([type]) => type);
}

function canonicalParentId(value: string, identity: ParentIdentity): string | null {
  const id = value.trim();
  if (!id) return null;
  if (identity === "text") return id;
  if (identity === "uuid") return UUID.test(id) ? id : null;
  if (identity === "integer-or-uuid" && UUID.test(id)) return id;
  // PostgreSQL integer casts otherwise turn a malformed historical link into
  // a visible 500. The parent-link boundary must treat that record exactly
  // like an unknown or stale parent, before asking the repository anything.
  return INTEGER.test(id) ? id : null;
}

/**
 * Enforces one unambiguous live business parent and that parent's module ACL.
 * This is intentionally a shared service boundary rather than controller
 * convention: future GED transports must call it before resolving storage.
 */
export async function assertGedVersionParentReadable(actorUserId: number, documentId: string): Promise<{ moduleKey: string; entityType: string; entityId: string }> {
  const links = await repoInternalListDocumentParentLinks(documentId);
  if (links.length > 1 && links.every(link => link.entity_type === "PIECE_TECHNIQUE_VERSION" && UUID.test(link.entity_id))) {
    const pieceId = await repoResolveRevisionBusinessParent(links.map(link => link.entity_id));
    if (!pieceId) opaqueNotFound();
    return assertGedParentLinkWritable(actorUserId, { entity_type: "PIECE_TECHNIQUE", entity_id: pieceId });
  }
  if (links.length !== 1) opaqueNotFound();
  const link = links[0];
  const policy = policyFor(link.entity_type);
  const entityId = policy ? canonicalParentId(link.entity_id, policy.identity) : null;
  if (!policy || !entityId) opaqueNotFound();
  if (!await repoInternalParentLinkExists(policy.canonicalType, entityId)) opaqueNotFound();

  const profile = await resolveAccessProfile(actorUserId);
  if (!profile || (policy.superadminOnly && !profile.is_superadmin) || !(profile.is_superadmin || profile.modules.some((entry) => entry.module_key === policy.moduleKey && entry.allowed))) {
    opaqueNotFound();
  }
  return { moduleKey: policy.moduleKey, entityType: policy.canonicalType, entityId };
}

/**
 * Validates a new business attachment before any file is promoted to the GED
 * vault. This closes ghost links and cross-module uploads at the same boundary
 * used for later byte delivery.
 */
export async function assertGedParentLinkWritable(
  actorUserId: number,
  link: { entity_type: string; entity_id: string }
): Promise<{ moduleKey: string; entityType: string; entityId: string }> {
  const policy = policyFor(link.entity_type);
  const entityId = policy ? canonicalParentId(link.entity_id, policy.identity) : null;
  if (!policy || !entityId) opaqueNotFound();
  if (!await repoInternalParentLinkExists(policy.canonicalType, entityId)) opaqueNotFound();

  const profile = await resolveAccessProfile(actorUserId);
  if (!profile || (policy.superadminOnly && !profile.is_superadmin) || !(profile.is_superadmin || profile.modules.some((entry) => entry.module_key === policy.moduleKey && entry.allowed))) {
    opaqueNotFound();
  }
  return { moduleKey: policy.moduleKey, entityType: policy.canonicalType, entityId };
}
