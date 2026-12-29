import type { DebitRule, MaterialRequirements } from './of-material';
import { canonicalizeStockUnitCode } from "../../../shared/stock-unit";
import { isMachiningOperation } from "./machining-group";
export type MaterialArticleDefaults = {
    traceability?: import("../../stock/validators/traceability").MaterialTraceability | null;
    active_material?: boolean;
    id: string;
    code: string;
    unite: string | null;
    client_proprietaire_id: string | null;
    grade: string | null;
    condition: string | null;
    sub_condition: string | null;
    longueur_mm: number | null;
    longueur_brut_mm: number | null;
    diametre_mm: number | null;
    largeur_mm: number | null;
    epaisseur_mm: number | null;
    source_bar_length_mm?: number | null;
};
export type MaterialPurchaseDefaults = {
    gamme_operation_id?: string | null;
    phase?: number | null;
    quantite: number;
    unite_prix: string | null;
    longueur_mm?: number | null;
    quantite_brut_mm?: number | null;
    /** Canonical PT yield: finished pieces produced by one raw blank. */
    quantite_pieces?: number | null;
};
export type MaterialConfigurationProposal = {
    operationId: string | null;
    requirements: MaterialRequirements;
    debitRule: DebitRule | null;
    supplyMode: 'PURCHASE' | 'CUSTOMER';
    purchaseLengthMm: number | null;
    sources: string[];
};
const positive = (value: number | null | undefined): number | null => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

/** A historical label or a live PT must never redefine a frozen OF phase. */
export function frozenCuttingOperations(
    operations: ReadonlyArray<{ id: string; phase: number; status: string }>,
    sources: ReadonlyArray<{ id: string; sourceId: string | null }>,
    frozen: unknown,
) {
    const phases = new Map<string, string | null>();
    if (Array.isArray(frozen)) for (const item of frozen) {
        if (item?.phase == null) continue;
        const key = String(item.phase);
        phases.set(key, phases.has(key) ? null : item.type_operation);
    }
    const byId = new Map(sources.map(source => [source.id, source.sourceId]));
    return operations.filter(op => op.status !== 'CANCELLED' && phases.get(String(op.phase)) === 'DECOUPE')
        .map(op => ({ id: op.id, phase: op.phase, sourceId: byId.get(op.id) ?? null }));
}

export function firstMachiningOperationForPrecutStock<T extends { id: string; phase: number; status: string }>(
    operations: readonly T[],
    frozen: unknown,
): T | undefined {
    if (!Array.isArray(frozen) || frozen.some(operation => operation?.type_operation === "DECOUPE")) return;
    const active = operations.filter(operation => operation.status !== "CANCELLED");
    const firstPhase = Math.min(...active.map(operation => operation.phase));
    const candidates = active.filter(operation => operation.phase === firstPhase);
    const definitions = frozen.filter(operation => String(operation?.phase) === String(firstPhase));
    if (candidates.length === 1 && definitions.length === 1 && isMachiningOperation(definitions[0].type_operation)) {
        return candidates[0];
    }
}

/** Candidate only. The frozen OF must still confirm the lot on its first active machining operation. */
export function precutPreparationCandidate(
    operations: readonly {id:string; phase?:number|null; type_operation?:string|null}[],
): {id:string;phase:number} | null {
    if (!operations.length || operations.some(op => !op.type_operation || !Number.isSafeInteger(op.phase) || Number(op.phase)<0)) return null;
    const candidate = firstMachiningOperationForPrecutStock(
        operations.map(op => ({id:op.id, phase:Number(op.phase), status:"TODO"})), operations,
    );
    return candidate ? { id:candidate.id, phase:candidate.phase } : null;
}

export function isPrecutUnitRule(rule: DebitRule | null | undefined): boolean {
    return rule?.form === "UNIT" && canonicalizeStockUnitCode(rule.stockUnit) === "u"
        && rule.unitsPerBlank === 1 && rule.kerfPerBlank === 0 && (rule.piecesPerBlank ?? 1) === 1;
}

/** Suggestions do not constitute reviewed technical or quality evidence. */
export function proposeMaterialConfiguration(purchase: MaterialPurchaseDefaults, article: MaterialArticleDefaults | undefined, operations: Array<{
    id: string;
    phase: number;
    sourceId: string | null;
}>, clientId: string | null): MaterialConfigurationProposal {
    const attached = purchase.gamme_operation_id ? operations.filter(o => o.sourceId === purchase.gamme_operation_id) : [];
    const phase = typeof purchase.phase === 'number' ? operations.filter(o => o.phase === purchase.phase) : [];
    const operation = attached.length === 1 ? attached[0] : phase.length === 1 ? phase[0] : operations.length === 1 ? operations[0] : undefined;
    const stockUnit = article?.unite?.trim() ?? '';
    const normalized = stockUnit.toUpperCase();
    const lengthUnit = normalized === 'MM' || normalized === 'M';
    const dimensions: Record<string, number> = {};
    const ptLength = positive(purchase.longueur_mm) ?? positive(purchase.quantite_brut_mm);
    const length = ptLength ?? (lengthUnit ? null : positive(article?.longueur_brut_mm) ?? positive(article?.longueur_mm));
    for (const [key, value] of Object.entries({ diametre_mm: article?.diametre_mm, longueur_mm: length, largeur_mm: article?.largeur_mm, epaisseur_mm: article?.epaisseur_mm })) {
        const dimension = positive(value);
        if (dimension !== null)
            dimensions[key] = dimension;
    }
    const raw = positive(purchase.quantite);
    const sameUnit = purchase.unite_prix?.trim().toUpperCase() === normalized;
    // Never use a 3 m stock bar as the per-piece consumption of a 110 mm blank.
    const piecesPerBlank = positive(purchase.quantite_pieces);
    // Keep the physical blank length intact.  The yield is kept separately so
    // requirement calculation rounds whole blanks before consuming stock.
    const unitsPerBlank = lengthUnit && ptLength !== null
        ? ptLength / (normalized === 'M' ? 1000 : 1)
        // The PT quantity is per finished piece. Restore a physical blank unit
        // when a yield is supplied (for instance 0.5 u x 2 pieces/brut = 1 u).
        : sameUnit && raw !== null ? raw * (piecesPerBlank ?? 1) : null;
    const debitRule: DebitRule | null = stockUnit && unitsPerBlank !== null ? {
        form: lengthUnit ? 'BAR' : ['M2', 'M²', 'MM2', 'MM²'].includes(normalized) ? 'SHEET' : 'UNIT', stockUnit, unitsPerBlank, kerfPerBlank: 0, yieldValidated: false,
        ...(piecesPerBlank !== null ? { piecesPerBlank } : {}),
    } : null;
    const owner = article?.client_proprietaire_id === clientId ? clientId : null;
    const sources: string[] = [];
    if (article)
        sources.push(`Article ${article.code}`);
    if (ptLength !== null || sameUnit && raw !== null)
        sources.push('Nomenclature matière de la PT');
    if (operation)
        sources.push('Opération rattachée');
    return { operationId: operation?.id ?? null, requirements: { grade: article?.grade ?? null, condition: article?.condition ?? null,
            ownerClientId: owner, dimensions, certificates: [], manualChecks: [] }, debitRule, supplyMode: owner ? 'CUSTOMER' : 'PURCHASE',
        purchaseLengthMm: lengthUnit ? positive(article?.longueur_mm) : null, sources };
}
