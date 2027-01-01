import { createHash } from "node:crypto";

const SUPPLIER_MATERIAL_RULES_VERSION = 3;
const DISPATCH_SUPPLIER_RULES_VERSION = 4;
export const QUANTITY_CONFIRMATION_RULES_VERSION = 5;
export const PREPARATION_RULES_VERSION = QUANTITY_CONFIRMATION_RULES_VERSION;
/** Unfrozen drafts adopt the current policy at review; frozen evidence keeps
 * the policy under which it was approved, even before production starts. */
export function preparationRulesVersion(order: {
  statut: string;
  preparation_rules_version: number | null;
  technical_snapshot_sha256: string | null;
}): number {
  // Unversioned, frozen work predates explicit per-order confirmation.
  const stored = order.preparation_rules_version ?? DISPATCH_SUPPLIER_RULES_VERSION;
  return order.statut === "BROUILLON" && !order.technical_snapshot_sha256
    ? Math.max(stored, PREPARATION_RULES_VERSION)
    : stored;
}
const REQUIRED_PREPARATION_KEYS = new Set(["plan", "material", "treatment", "subcontract"]);
export type PreparationStatus =
  | "READY"
  | "MISSING"
  | "BLOCKED"
  | "NOT_REQUIRED";
export type PreparationItem = {
  key: string;
  label: string;
  status: PreparationStatus;
  required: boolean;
  detail: string;
  scope: "VERSION" | "OF";
};
export type PreparationDecisions = {
  part_variant?: string | null;
  material?: { mode: "REQUIRED" | "NOT_REQUIRED"; reason?: string };
  treatment?: { mode: "REQUIRED" | "NOT_REQUIRED"; reason?: string };
  subcontract?: { mode: "REQUIRED" | "NOT_REQUIRED"; reason?: string };
  programming?: {
    mode: "NONE" | "EXISTING" | "TASK";
    reason?: string;
    reference?: string;
    task_id?: string;
    estimated_hours?: number;
  };
  manufacturing_plan_required?: boolean;
};

/** Incomplete optional choices remain completable after the planning freeze. */
export function programmingDecisionDefined(decision: PreparationDecisions["programming"]): boolean {
  if (decision?.mode === "NONE") return (decision.reason?.trim().length ?? 0) >= 3;
  if (decision?.mode === "EXISTING") return Boolean(decision.reference?.trim());
  return decision?.mode === "TASK"
    && Boolean(decision.task_id?.trim())
    && Number.isFinite(decision.estimated_hours)
    && Number(decision.estimated_hours) > 0;
}
export type PurchaseEvidence = {
  supplier_material?: boolean;
  gamme_operation_id?: string | null;
  article_policy?: {stock_managed:boolean;consumption_mode:"UNIT"|"GLOBAL_PACK";receipt_quality_required:boolean;unit:string|null;consumable:boolean}|null;
  id: string;
  type_achat: string;
  article_id: string | null;
  designation: string | null;
  quantite: number;
  unite_prix: string | null;
  fournisseur_id: string | null;
  piece_technique_version_id: string | null;
};
export type PreparationFacts = {
  version_id: string | null;
  version_status: string | null;
  version_current: boolean;
  manufacturing_mode: string;
  index_rework?: boolean;
  symmetric_finishing?: { common_number: string; route_current: boolean };
  shared_blank?: { source: string; valid: boolean; pieces_per_blank: number };
  decisions: PreparationDecisions;
  purchases: PurchaseEvidence[];
  client_plan_count: number;
  manufacturing_plan_count: number;
  required_documents_missing: number;
  operations?: readonly {
    id?: string;
    phase?: number | null;
    type_operation?: string | null;
    manual_rework?: boolean;
    programmation_minutes?: number | null;
    numero_programme?: string | null;
  }[];
  routing_count: number;
  invalid_operations: number;
  operation_issues?: string[];
  component_count: number;
  invalid_components: number;
  quality_plan_id: string | null;
  quality_characteristic_count: number;
  programming_task_valid: boolean;
  programming_reference_valid?: boolean;
  stock_review_current: boolean;
  sheet_current: boolean;
};

export type PreparationOperation = {
  manual_rework?: boolean;
  designation: string;
  type_operation?: string | null;
  cf_id: string | null;
  machine_family_code: string | null;
  tp: number;
  tf_unit: number;
};

/** Preparation proves a route, not an assigned slot. Manual work uses a poste;
 * external lead time is not a productive CNC cycle and may still be unknown. */
export function preparationOperationIssues(operation: PreparationOperation): string[] {
  const issues: string[] = [];
  const type = operation.type_operation;
  const manualRework = type === "REPRISE" && !!operation.cf_id && operation.manual_rework === true && !operation.machine_family_code;
  const cnc = !type || (!manualRework && ["TOURNAGE", "FRAISAGE", "REPRISE"].includes(type));
  if (!operation.designation?.trim()) issues.push("Désignation manquante");
  if (cnc && !operation.cf_id) issues.push("Centre de frais manquant");
  if (cnc && !operation.machine_family_code) issues.push("Famille machine manquante");
  const setup = Number(operation.tp), cycle = Number(operation.tf_unit);
  if (!Number.isFinite(setup) || !Number.isFinite(cycle) || setup < 0 || cycle < 0)
    issues.push("Temps invalide");
  else if (type !== "SOUS_TRAITANCE" && setup + cycle <= 0)
    issues.push("Temps de préparation ou de fabrication requis");
  return issues;
}

/** Stable nested-object order; arrays preserve the domain order of phases and allocations. */
export function sourceHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

function missingPurchaseFields(purchase: PurchaseEvidence, supplierRequired: boolean): string[] {
  return [
    ...(!purchase.article_id ? ["article"] : []),
    ...(!(purchase.quantite > 0) ? ["quantité"] : []),
    ...(!purchase.unite_prix?.trim() ? ["unité"] : []),
    ...(!purchase.designation?.trim() ? ["désignation"] : []),
    ...(supplierRequired && !purchase.fournisseur_id ? ["fournisseur"] : []),
  ];
}

function hasSupplierProvidedBlank(facts: PreparationFacts, supplierRequired: boolean): boolean {
  if (!facts.version_id || facts.manufacturing_mode !== "SIMPLE" || facts.component_count !== 0) return false;
  const operations = [...(facts.operations ?? [])].sort((a, b) => (a.phase ?? 0) - (b.phase ?? 0));
  const [first, next] = operations;
  if (!first?.id || first.phase == null || first.phase === next?.phase ||
      first.type_operation !== "SOUS_TRAITANCE") return false;

  const purchases = facts.purchases.filter(purchase =>
    purchase.type_achat === "SOUS_TRAITANCE" && purchase.supplier_material &&
    purchase.piece_technique_version_id === facts.version_id && purchase.gamme_operation_id === first.id,
  );
  return purchases.length === 1 && missingPurchaseFields(purchases[0], supplierRequired).length === 0;
}

/** Guide the operator with the same evidence used for validation. This hint
 * is not persisted in the approved dossier or its hash. */
export function materialDecisionMode(f: PreparationFacts, rulesVersion = PREPARATION_RULES_VERSION) {
  if (f.index_rework || f.symmetric_finishing || f.shared_blank) return "AUTOMATIC";
  if (f.purchases.some(p => p.type_achat === "MATIERE" && p.piece_technique_version_id === f.version_id)) return "REQUIRED";
  if (rulesVersion < 2 || f.manufacturing_mode === "ASSEMBLY") return "CHOICE";
  if (rulesVersion >= SUPPLIER_MATERIAL_RULES_VERSION &&
      hasSupplierProvidedBlank(f, rulesVersion < DISPATCH_SUPPLIER_RULES_VERSION)) return "SUPPLIER";
  return "REQUIRED";
}

export function suitableSymmetricFinishingRoute(facts: Pick<PreparationFacts,
  "manufacturing_mode" | "component_count" | "operations" | "purchases" | "decisions">): boolean {
  return facts.manufacturing_mode === "SIMPLE" && facts.component_count === 0
    && Boolean(facts.operations?.length && facts.operations.every(op => op.type_operation
      && !["DECOUPE", "ASSEMBLAGE"].includes(op.type_operation)))
    && !facts.purchases.some(p => p.type_achat === "MATIERE" || p.supplier_material)
    && facts.decisions.material?.mode !== "REQUIRED";
}

export function evaluatePreparation(f: PreparationFacts, rulesVersion = PREPARATION_RULES_VERSION): PreparationItem[] {
  const legacy = rulesVersion < 2;
  // Frozen dossiers keep the supplier evidence used for their approval.
  const supplierAtPreparation = rulesVersion < DISPATCH_SUPPLIER_RULES_VERSION;
  const items: PreparationItem[] = [];
  const add = (
    key: string,
    label: string,
    ready: boolean,
    detail: string,
    scope: "VERSION" | "OF" = "VERSION",
    required = legacy || REQUIRED_PREPARATION_KEYS.has(key),
  ) => {
    items.push({
      key,
      label,
      status: ready ? "READY" : legacy && !required ? "NOT_REQUIRED" : "MISSING",
      required,
      detail,
      scope,
    });
  };
  add(
    "index",
    "Indice technique",
    Boolean(f.version_id) &&
      f.version_status !== "OBSOLETE",
    "Indice et révision sélectionnés pour cet OF.",
  );
  // Identity is an integrity guard, separate from the business rubrics.
  // A draft/obsolete revision cannot be frozen under another revision's evidence.
  if (items[0].status !== "READY") items[0].status = "BLOCKED";
  add(
    "plan",
    "Plan client",
    f.client_plan_count > 0,
    "Plan GED applicable, propre et lié à cet indice.",
  );
  add(
    "manufacturing_plan",
    "Plan de fabrication",
    f.manufacturing_plan_count > 0,
    "Plan atelier de cet indice.",
    "VERSION",
    legacy && f.decisions.manufacturing_plan_required === true,
  );
  if (!f.decisions.manufacturing_plan_required && f.manufacturing_plan_count === 0)
    items[items.length - 1].status = "NOT_REQUIRED";
  add(
    "documents",
    legacy ? "Documents requis" : "Documents",
    f.required_documents_missing === 0,
    "Exigences documentaires de la révision.",
  );
  // Use the selected routing (or its frozen copy). No synthetic decisions are
  // written to the shared profile when the parent only assembles subcomponents.
  const assembly = !legacy && f.manufacturing_mode === "ASSEMBLY"
    && (f.operations?.length ?? 0) > 0 && f.operations?.every(op => Boolean(op.type_operation));
  const materialMode = materialDecisionMode(f, rulesVersion);
  const hasCut = f.operations?.some(op => op.type_operation === "DECOUPE");
  const hasExternal = f.operations?.some(op => op.type_operation === "SOUS_TRAITANCE");
  for (const [key, label, category] of [
    ["material", "Matière première", "MATIERE"],
    ["treatment", "Procédés spéciaux", "TRAITEMENT"],
    ["subcontract", "Sous-traitance", "SOUS_TRAITANCE"],
  ] as const) {
    const decision = f.decisions[key];
    const rows = f.purchases.filter(
      (p) =>
        p.type_achat === category &&
        p.piece_technique_version_id === f.version_id,
    );
    const absentFromAssembly = assembly && !decision && rows.length === 0
      && (key === "material" ? !hasCut : !hasExternal);
    const suppliedWithBlank = key === "material" && materialMode === "SUPPLIER" && decision?.mode !== "REQUIRED";
    if(key==="material" && f.index_rework){
      const valid=!hasCut && !rows.length && !assembly;
      items.push({key,label,scope:"OF",required:!valid,status:valid?"NOT_REQUIRED":"BLOCKED",
        detail:valid?"Pièces déjà débitées pour la reprise.":"Vérifiez la sortie et la gamme de reprise."});
      continue;
    }
    if (key === "material" && f.shared_blank) {
      const feed = f.shared_blank;
      const first = [...(f.operations ?? [])].sort((a,b) => (a.phase ?? 0) - (b.phase ?? 0))[0];
      const compatible = feed.valid && suitableSymmetricFinishingRoute(f) &&
        ["FRAISAGE","TOURNAGE","REPRISE"].includes(first?.type_operation ?? "");
      items.push({key, label:"Brut partagé", scope:"OF", required:!compatible, status:compatible?"NOT_REQUIRED":"BLOCKED",
        detail:compatible ? `Découpe sur ${feed.source} · ${feed.pieces_per_blank} pièces par brut pour cet OF.`
          : `Vérifiez ${feed.source}. Commencez cet OF par l’usinage, sans autre matière, découpe ou assemblage.`});
      continue;
    }
    const finishing = key === "material" ? f.symmetric_finishing : undefined;
    if (finishing) {
      const compatible = finishing.route_current && suitableSymmetricFinishingRoute(f);
      items.push({key, label, scope:"OF", required:!compatible, status:compatible?"NOT_REQUIRED":"BLOCKED",
        detail:compatible ? `Pièce issue de l’usinage commun ${finishing.common_number}.`
          : `Vérifiez la gamme commune ${finishing.common_number} et retirez le brut, le débit ou l’assemblage de la gamme de finition.`});
      continue;
    }
    const notRequired = absentFromAssembly || suppliedWithBlank || (
      (key !== "material" || materialMode === "CHOICE") &&
      decision?.mode === "NOT_REQUIRED" &&
      (decision.reason?.trim().length ?? 0) >= 3 &&
      rows.length === 0);
    const missing = rows.flatMap(p => {
      const service = category !== "MATIERE";
      const fields = missingPurchaseFields(p, service && supplierAtPreparation);
      if (service && !supplierAtPreparation && (!p.gamme_operation_id || !f.operations?.some(op =>
        op.id === p.gamme_operation_id && op.type_operation === "SOUS_TRAITANCE" && op.phase != null
      ))) fields.push("phase de sous-traitance");
      return fields.length ? [`${p.designation?.trim() || "Ligne d’achat"} · ${fields.join(", ")} à renseigner`] : [];
    });
    const complete = rows.length > 0 && missing.length === 0;
    add(
      key,
      label,
      complete,
      suppliedWithBlank ? "Le fournisseur apporte la matière de l’ébauche lors de la première phase sous-traitée."
        : absentFromAssembly ? "Aucun besoin de cette catégorie sur la gamme de cet assemblage."
        : notRequired ? decision!.reason!
        : missing.length ? missing.join(" · ")
        : complete ? "Lignes d’achat complètes pour cet indice."
        : "Aucune ligne d’achat applicable à cet indice et à la gamme de cet OF.",
      "VERSION",
      !notRequired,
    );
    if (notRequired) items[items.length - 1].status = "NOT_REQUIRED";
  }
  const consumables=f.purchases.filter(p=>p.type_achat==="CONSOMMABLE");
  if(consumables.length) add("consumables","Consommables",consumables.every(p=>p.article_id&&p.quantite>0&&p.designation?.trim()
    &&p.article_policy?.consumable&&p.article_policy.unit&&p.piece_technique_version_id===f.version_id),
    "Article consommable, quantité et unité définis pour cet indice. Le fournisseur et le prix se confirment lors de l’achat.");
  add(
    "structure",
    "Structure de fabrication",
    f.invalid_components === 0 &&
      (f.manufacturing_mode === "ASSEMBLY"
        ? f.component_count > 0
        : f.component_count === 0),
    "Composants cohérents avec le mode de fabrication.",
  );
  add(
    "routing",
    "Gamme",
    f.routing_count > 0 && f.invalid_operations === 0,
    f.operation_issues?.length ? f.operation_issues.join(" ; ") : "Opérations, ressources et temps renseignés ; gamme publiable ou déjà applicable.",
    "VERSION",
    true,
  );
  add(
    "quality",
    "Plan de contrôle",
    Boolean(f.quality_plan_id) && f.quality_characteristic_count > 0,
    "Plan publié pour cet indice, avec caractéristiques de contrôle.",
  );
  const p = f.decisions.programming;
  const programReady =
    p?.mode === "NONE"
      ? (p.reason?.trim().length ?? 0) >= 3
      : p?.mode === "EXISTING"
        ? (p.reference?.trim().length ?? 0) > 0 &&
          f.programming_reference_valid === true
        : p?.mode === "TASK" &&
          Boolean(p.task_id) &&
          (p.estimated_hours ?? 0) > 0 &&
          f.programming_task_valid;
  add(
    "programming",
    "Programmation",
    Boolean(programReady),
    "Décider : sans programme, programme référencé, ou tâche affectée et estimée.",
  );
  if (assembly && !p && !f.operations?.some(op =>
    op.programmation_minutes != null || op.numero_programme?.trim()
      || (!op.manual_rework && ["TOURNAGE", "FRAISAGE", "REPRISE"].includes(op.type_operation ?? "")))) {
    const programming = items[items.length - 1];
    programming.status = "NOT_REQUIRED";
    programming.detail = "Aucune programmation définie pour les opérations de cet assemblage.";
  }
  add(
    "stock_compatibility",
    rulesVersion >= QUANTITY_CONFIRMATION_RULES_VERSION ? "Quantité à fabriquer" : "Stock et anciens indices",
    f.stock_review_current,
    rulesVersion >= QUANTITY_CONFIRMATION_RULES_VERSION
      ? f.stock_review_current
        ? "Quantité confirmée pour cet OF."
        : "Vérifiez les lots disponibles et confirmez la quantité à fabriquer."
      : "Décision propre à cet OF, à renouveler si les disponibilités changent.",
    "OF",
    legacy || rulesVersion >= QUANTITY_CONFIRMATION_RULES_VERSION,
  );
  add(
    "self_inspection",
    "Fiche d’autocontrôle",
    f.sheet_current,
    "Fiche vierge générée depuis le plan publié et la définition courante.",
    "OF",
  );
  return items;
}

export function isPreparationReady(items: readonly PreparationItem[]): boolean {
  return items.every((x) => x.status !== "BLOCKED" && (!x.required || x.status === "READY"));
}

export function preparationWarnings(items: readonly PreparationItem[]): PreparationItem[] {
  return items.filter((item) => item.key !== "documents" && !item.required && item.status === "MISSING");
}

export function planningUrgency(params: {
  now: Date;
  waitStartedAt: string | null;
  status: string;
  totalOperations: number;
  plannedOperations: number;
  covered: boolean;
}) {
  const eligible =
    ["BROUILLON", "PLANIFIE"].includes(params.status) && !params.covered;
  const complete =
    params.totalOperations > 0 &&
    params.plannedOperations >= params.totalOperations;
  const start = params.waitStartedAt
    ? new Date(params.waitStartedAt).getTime()
    : NaN;
  const due = start + 48 * 60 * 60 * 1000;
  return {
    planning_state: complete
      ? "COMPLETE"
      : params.plannedOperations > 0
        ? "PARTIAL"
        : "NONE",
    overdue:
      eligible &&
      !complete &&
      Number.isFinite(due) &&
      params.now.getTime() >= due,
    deadline: Number.isFinite(due) ? new Date(due).toISOString() : null,
  };
}
