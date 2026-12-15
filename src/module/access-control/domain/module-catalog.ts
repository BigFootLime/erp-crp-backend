// Catalogue des modules ERP soumis au filtrage d'accès (#326 / back #200).
// Miroir exact du seed db/patches/20260727_admin_access_tower_326.sql : la base fait
// autorité sur les DÉCISIONS (défauts, overrides), le code fait autorité sur la
// RÉSOLUTION chemin -> module, qui doit rester déterministe même base injoignable.

export type ModuleCatalogEntry = {
  module_key: string;
  label: string;
  description: string;
  category: string;
  api_prefixes: readonly string[];
  nav_page_keys: readonly string[];
  is_protected: boolean;
  sort_order: number;
};

export const MODULE_CATALOG: readonly ModuleCatalogEntry[] = [
  {
    module_key: "clients",
    label: "Clients",
    description: "Comptes clients, contacts, adresses et conditions de règlement.",
    category: "Commerce",
    api_prefixes: ["/clients", "/payment-modes", "/billers", "/banking-info"],
    nav_page_keys: ["clients"],
    is_protected: false,
    sort_order: 10,
  },
  {
    module_key: "devis",
    label: "Devis",
    description: "Chiffrage et cycle de vie des devis clients.",
    category: "Commerce",
    // Les référentiels de création de devis restent sur leurs URL historiques
    // afin que les clients existants puissent les consommer sans contournement.
    api_prefixes: ["/devis", "/conditions-paiement", "/compte-vente"],
    nav_page_keys: ["devis"],
    is_protected: false,
    sort_order: 20,
  },
  {
    module_key: "commandes-clients",
    label: "Commandes clients",
    description: "Commandes fermes, cadres et internes, appels de livraison.",
    category: "Commerce",
    api_prefixes: ["/commandes", "/demand-pilot"],
    nav_page_keys: ["commandes"],
    is_protected: false,
    sort_order: 30,
  },
  {
    module_key: "livraisons",
    label: "Livraisons",
    description: "Préparation, expédition et bons de livraison.",
    category: "Commerce",
    api_prefixes: ["/livraisons"],
    nav_page_keys: ["livraisons", "livraisons-preparation"],
    is_protected: false,
    sort_order: 40,
  },
  {
    module_key: "affaires",
    label: "Affaires",
    description: "Affaires commerciales et projets rattachés.",
    category: "Commerce",
    api_prefixes: ["/affaires"],
    nav_page_keys: ["affaires"],
    is_protected: false,
    sort_order: 50,
  },
  {
    module_key: "facturation",
    label: "Facturation",
    description: "Factures, avoirs, règlements, relances et tarification.",
    category: "Commerce",
    api_prefixes: ["/electronic-invoicing", "/supplier-invoices", "/factures", "/proformas", "/avoirs", "/paiements", "/tarification", "/adv-reminders", "/accounting-exports"],
    nav_page_keys: ["factures", "relances"],
    is_protected: false,
    sort_order: 60,
  },
  {
    module_key: "reporting-commercial",
    label: "Reporting commercial",
    description: "Indicateurs commerciaux et exports gouvernés.",
    category: "Commerce",
    api_prefixes: ["/reporting", "/margins"],
    nav_page_keys: ["reporting-commercial"],
    is_protected: false,
    sort_order: 70,
  },
  {
    module_key: "fournisseurs",
    label: "Fournisseurs",
    description: "Référentiel fournisseurs et écosystème achat.",
    category: "Achats",
    api_prefixes: ["/fournisseurs"],
    nav_page_keys: ["fournisseurs"],
    is_protected: false,
    sort_order: 80,
  },
  {
    module_key: "commandes-fournisseurs",
    label: "Commandes fournisseurs",
    description: "Bons de commande fournisseurs et suivi des accusés.",
    category: "Achats",
    // The work-package ledger is part of procurement custody, not a shared
    // endpoint.  Keeping this prefix here makes the account module gate deny it
    // when the purchasing module is disabled.
    api_prefixes: ["/commandes-fournisseurs", "/replenishment-proposals", "/subcontract-work-packages", "/procurement-reliability"],
    nav_page_keys: ["commandes-fournisseurs"],
    is_protected: false,
    sort_order: 90,
  },
  {
    module_key: "pieces-techniques",
    label: "Données techniques",
    description: "Pièces techniques, versions, gammes et dossiers d’opération.",
    category: "Production",
    api_prefixes: [
      "/pieces-techniques",
      "/piece-technique-versions",
      "/pieces-families",
      "/methodes",
      "/gammes",
      "/dossiers",
    ],
    nav_page_keys: ["pieces-techniques"],
    is_protected: false,
    sort_order: 100,
  },
  {
    module_key: "finitions",
    label: "Bibliothèque de finitions",
    description: "Référentiel contrôlé des traitements et finitions de surface.",
    category: "Production",
    api_prefixes: ["/finitions"],
    nav_page_keys: ["finitions"],
    is_protected: false,
    sort_order: 101,
  },
  {
    module_key: "methodes-centres-frais",
    label: "Méthodes — Centres de frais",
    description: "Centres de frais, tarifs versionnés et référentiel associé.",
    category: "Production",
    api_prefixes: ["/methodes/centres-frais", "/centre-frais"],
    nav_page_keys: ["methodes-centres-frais"],
    is_protected: false,
    sort_order: 102,
  },
  {
    module_key: "methodes-parc-machines",
    label: "Méthodes — Parc machine",
    description: "Qualification du parc machine et familles de machines.",
    category: "Production",
    api_prefixes: ["/methodes/machines", "/methodes/familles-machine"],
    nav_page_keys: ["methodes-parc-machines"],
    is_protected: false,
    sort_order: 103,
  },
  {
    module_key: "production",
    label: "Production",
    description: "Ordres de fabrication, pointages et poste opérateur.",
    category: "Production",
    api_prefixes: ["/production", "/programmations"],
    nav_page_keys: [
      "production-dashboard",
      "machines-postes",
      "production-readiness",
      "production-execution",
      "atelier-station",
      "production-pointages",
      "ordres-fabrication",
    ],
    is_protected: false,
    sort_order: 110,
  },
  {
    module_key: "planning",
    label: "Planning",
    description: "Ordonnancement des OF et calendriers de capacité.",
    category: "Production",
    api_prefixes: ["/planning"],
    nav_page_keys: ["production-planning", "production-calendars"],
    is_protected: false,
    sort_order: 111,
  },
  {
    module_key: "qualite",
    label: "Qualité",
    description: "Plans de contrôle, non-conformités, réceptions et dérogations.",
    category: "Qualité",
    api_prefixes: ["/qualite", "/receptions"],
    nav_page_keys: ["qualite-center", "qualite-controls", "qualite-non-conformities", "receptions"],
    is_protected: false,
    sort_order: 120,
  },
  {
    module_key: "metrologie",
    label: "Métrologie",
    description: "Parc de moyens de mesure, étalonnages et certificats.",
    category: "Qualité",
    api_prefixes: ["/metrologie"],
    nav_page_keys: ["metrologie"],
    is_protected: false,
    sort_order: 130,
  },
  {
    module_key: "tracabilite",
    label: "Traçabilité",
    description: "Chaînage matière, généalogie des lots et dossiers as-built.",
    category: "Qualité",
    api_prefixes: ["/traceability", "/asbuilt"],
    nav_page_keys: ["traceabilite"],
    is_protected: false,
    sort_order: 140,
  },
  {
    module_key: "stock",
    label: "Stock",
    description: "Articles, mouvements, emplacements et inventaires.",
    category: "Stock",
    api_prefixes: ["/stock"],
    nav_page_keys: [
      "stock-dashboard",
      "receptions",
      "stock-articles",
      "stock-mouvements",
      "stock-base-old",
      "stock-base-new",
      "stock-inventaires",
    ],
    is_protected: false,
    sort_order: 150,
  },
  {
    module_key: "outillage",
    label: "Outillage",
    description: "Parc d’outils coupants et sorties atelier.",
    category: "Stock",
    api_prefixes: ["/outils"],
    nav_page_keys: ["outils", "outils-new", "outils-retirer"],
    is_protected: false,
    sort_order: 160,
  },
  {
    module_key: "temps-deplacements",
    label: "Temps & Déplacements",
    description: "Pointages horaires et frais kilométriques.",
    category: "Ressources humaines",
    api_prefixes: ["/time-clock"],
    nav_page_keys: ["td-*"],
    is_protected: false,
    sort_order: 170,
  },
  {
    module_key: "pilotage-projet",
    label: "Pilotage projet",
    description: "Project Office : lots, jalons, décisions et preuves.",
    category: "Système",
    api_prefixes: ["/project-office"],
    nav_page_keys: ["po-*"],
    is_protected: false,
    sort_order: 180,
  },
  {
    module_key: "import-clipper",
    label: "Migration CLIPPER",
    description: "Assistant de reprise des données historiques CLIPPER.",
    category: "Système",
    api_prefixes: ["/import-assistant"],
    nav_page_keys: ["import-assistant"],
    is_protected: false,
    sort_order: 190,
  },
  {
    module_key: "ged",
    label: "Gestion documentaire",
    description: "Documents contrôlés, versions, classes documentaires et validations.",
    category: "Système",
    api_prefixes: ["/ged"],
    nav_page_keys: ["ged"],
    is_protected: false,
    sort_order: 195,
  },
  {
    module_key: "parametrage-erp",
    label: "Paramétrage ERP",
    description: "Configuration de l’entreprise, démarrage et données de référence. Accès attribuable par compte.",
    category: "Système",
    api_prefixes: ["/admin/erp-settings", "/admin/onboarding", "/admin/reference-data"],
    nav_page_keys: ["erp-settings", "reference-data"],
    is_protected: false,
    sort_order: 198,
  },
  {
    module_key: "administration",
    label: "Administration",
    description: "Comptes, rôles et tour de contrôle des accès réservés au superadministrateur.",
    category: "Système",
    api_prefixes: ["/admin", "/audit-logs"],
    nav_page_keys: ["administration", "acces"],
    is_protected: true,
    sort_order: 200,
  },
] as const;

export const MODULE_KEYS: readonly string[] = MODULE_CATALOG.map((entry) => entry.module_key);

export const PROTECTED_MODULE_KEYS: readonly string[] = MODULE_CATALOG.filter(
  (entry) => entry.is_protected
).map((entry) => entry.module_key);

/**
 * A deliberately narrow authenticated surface: these three material master
 * data pages do not grant the surrounding Stock module (articles, inventory,
 * movements, or exports).
 */
export const AUTHENTICATED_MATIERE_REFERENTIAL_MODULE_KEY = "matiere-referentiels";
export const AUTHENTICATED_MATIERE_REFERENTIAL_PAGE_KEYS = [
  "matiere-nuances",
  "matiere-etats",
  "matiere-sous-etats",
] as const;

const AUTHENTICATED_MATIERE_REFERENTIAL_PATHS = new Set([
  "/stock/matiere-referential-capabilities",
  "/stock/matiere-nuances",
  "/stock/matiere-etats",
  "/stock/matiere-sous-etats",
]);

export function getModuleCatalogEntry(moduleKey: string): ModuleCatalogEntry | null {
  return MODULE_CATALOG.find((entry) => entry.module_key === moduleKey) ?? null;
}

/**
 * Un module protégé n'est jamais refusé par le gate. La réponse vient du catalogue
 * de code et non de la base : c'est ce qui garantit qu'aucune décision, même
 * erronée, ne puisse rendre l'ERP inadministrable.
 */
export function isProtectedModuleKey(moduleKey: string): boolean {
  return PROTECTED_MODULE_KEYS.includes(moduleKey);
}

// Index préfixe -> module, trié du plus long au plus court : le gate doit choisir
// « /commandes-fournisseurs » et jamais « /commandes » pour un bon de commande.
const PREFIX_INDEX: ReadonlyArray<{ prefix: string; module_key: string }> = MODULE_CATALOG.flatMap(
  (entry) => entry.api_prefixes.map((prefix) => ({ prefix, module_key: entry.module_key }))
).sort((a, b) => b.prefix.length - a.prefix.length);

const API_ROOT = "/api/v1";

function normalizePath(path: string): string {
  const withoutQuery = path.split("?")[0]?.split("#")[0] ?? "";
  // Le gate est monté dans le routeur v1 (chemin relatif), mais la fonction doit
  // rester utilisable avec une URL complète (tests, journalisation, outillage).
  const withoutRoot = withoutQuery.startsWith(API_ROOT)
    ? withoutQuery.slice(API_ROOT.length)
    : withoutQuery;
  const prefixed = withoutRoot.startsWith("/") ? withoutRoot : `/${withoutRoot}`;
  return prefixed.length > 1 ? prefixed.replace(/\/+$/, "") : prefixed;
}

/** Exact collection routes and their single-ID PATCH forms only. */
export function isAuthenticatedMatiereReferentialRequest(
  path: string | null | undefined,
  method: string | null | undefined
): boolean {
  if (typeof path !== "string") return false;
  const normalized = normalizePath(path);
  if (method?.toUpperCase() === "GET") return AUTHENTICATED_MATIERE_REFERENTIAL_PATHS.has(normalized);
  if (method?.toUpperCase() === "POST") return AUTHENTICATED_MATIERE_REFERENTIAL_PATHS.has(normalized)
    && normalized !== "/stock/matiere-referential-capabilities";
  return method?.toUpperCase() === "PATCH"
    && /^\/stock\/matiere-(nuances|etats|sous-etats)\/[^/]+$/.test(normalized);
}

/**
 * Résout la clé de module d'un chemin d'API. Le plus long préfixe gagne, et un
 * préfixe ne correspond que sur une frontière de segment : « /commandes » ne doit
 * jamais capter « /commandes-fournisseurs ». Retourne
ull` pour les surfaces
 * d'infrastructure partagée (/auth, /users, /codes, /notifications…), qui ne sont
 * rattachées à aucun module et ne sont donc jamais filtrées.
 */
export function resolveModuleKeyForPath(path: string | null | undefined): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  const normalized = normalizePath(path);
  for (const entry of PREFIX_INDEX) {
    if (normalized === entry.prefix || normalized.startsWith(`${entry.prefix}/`)) {
      return entry.module_key;
    }
  }
  return null;
}

const SHARED_COMMERCIAL_REFERENCE_READS: Readonly<Record<string, readonly string[]>> = {
  "/conditions-paiement": ["clients", "devis"],
  "/compte-vente": ["clients", "devis"],
};

// Label printing is a stock operation, including for operators with no Production access.
const RETURN_PRINT_REFERENCE = /^\/receptions\/[^/]+\/lines\/[^/]+\/operator-control\/return\/stock-movements\/[^/]+\/stock-reference$/;
const RECEPTION_READ_PATH = /^\/receptions(?:\/(?:processing|kpis|expected-lines|[^/]+(?:\/lines\/[^/]+\/(?:processing|operator-control\/return(?:\/[^/]+\/documents\/[^/]+)?)|\/documents\/[^/]+\/download)?))?$/;
const RECEPTION_TREATMENT_WRITE_PATH = /^\/receptions\/(?:grouped|[^/]+\/(?:confirm|documents|lines\/[^/]+\/(?:operator-control\/return|subcontract-origins)))$/;

/**
 * Resolves the only two commercial reference readers shared by Clients and
 * Devis. This is exact-path GET handling: nested paths, mutations and every
 * other Devis route keep their ordinary single-module resolution.
 */
export function resolveModuleAccessKeysForRequest(
  path: string | null | undefined,
  method: string | null | undefined
): readonly string[] | null {
  if (typeof path !== "string" || path.length === 0) return null;

  const normalized = normalizePath(path);
  if (method?.toUpperCase() === "GET" && RETURN_PRINT_REFERENCE.test(normalized)) return ["stock"];
  if ((method?.toUpperCase() === "GET" && RECEPTION_READ_PATH.test(normalized)) ||
      (method?.toUpperCase() === "POST" && RECEPTION_TREATMENT_WRITE_PATH.test(normalized))) {
    return ["qualite", "stock"];
  }
  if (method?.toUpperCase() === "GET") {
    const shared = SHARED_COMMERCIAL_REFERENCE_READS[normalized];
    if (shared) return shared;
  }

  const moduleKey = resolveModuleKeyForPath(normalized);
  return moduleKey ? [moduleKey] : null;
}
