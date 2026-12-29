import type { PoolClient } from "pg";

import { HttpError } from "../../utils/httpError";

type DbQueryer = Pick<PoolClient, "query">;

export type CutoverBusinessNumberScope = "AFFAIRE_LIVRAISON" | "BON_LIVRAISON";

const CUTOVER_BUSINESS_NUMBER_SCOPES = new Set<CutoverBusinessNumberScope>([
  "AFFAIRE_LIVRAISON",
  "BON_LIVRAISON",
]);

const ASCII_SEGMENT = /[^A-Z0-9]+/g;
const ASCII_PLAN_SEPARATOR = /[^A-Z0-9]+/g;

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

function yearFromDate(d: Date): number {
  const y = d.getUTCFullYear();
  if (!Number.isFinite(y) || y < 1970) throw new Error("Invalid date for code generation");
  return y;
}

/**
 * A delivery/business reference is a business date, not a UTC timestamp.
 * Formatting it in Paris avoids assigning the prior year's prefix shortly after
 * midnight in France.
 */
export function businessYearInParis(date: Date = new Date()): string {
  const year = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "2-digit",
  }).format(date);
  if (!/^\d{2}$/.test(year)) throw new Error("Invalid Paris business year");
  return year;
}

type CutoverBusinessNumberRow = {
  next_value: string;
  active: boolean;
};

/**
 * Returns the next configured cutover number only after an explicit activation.
 * Databases that have not received the cutover patch retain their legacy
 * generator; every other database failure remains visible to the caller.
 */
async function nextActiveCutoverBusinessNumber(
  tx: DbQueryer,
  scope: CutoverBusinessNumberScope
): Promise<number | null> {
  // `to_regclass` is deliberately checked first: catching 42P01 after an
  // UPDATE would leave the surrounding PostgreSQL business transaction aborted.
  const relation = await tx.query<{ relation: string | null }>(
    "SELECT to_regclass($1)::text AS relation",
    ["public.cutover_business_number_sequences"]
  );
  if (!relation.rows[0]?.relation) return null;
  // A BL drafted on the normal sequence and an administrator switching
  // sequences must see one another. Drafts can share this lock until commit.
  if (scope === "BON_LIVRAISON") {
    const standard = await tx.query(
      "SELECT scope FROM public.cutover_business_number_sequences WHERE scope = $1 AND NOT active FOR SHARE",
      [scope]
    );
    if (standard.rows.length) return null;
  }
  const allocated = await tx.query<{ allocated_value: string }>(
    `
      UPDATE public.cutover_business_number_sequences
      SET next_value = next_value + 1,
          updated_at = now()
      WHERE scope = $1
        AND active = TRUE
      RETURNING (next_value - 1)::text AS allocated_value
    `,
    [scope]
  );
  const raw = allocated.rows[0]?.allocated_value;
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid configured ${scope} sequence value`);
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid configured ${scope} sequence value`);
  return value;
}

/**
 * Transactional activation helper for the future SuperAdmin/MFA cutover flow.
 * It can activate a suggested sequence or replay the same activation, but never
 * lowers, resets, or silently reconfigures an active business counter.
 */
export async function activateCutoverBusinessNumberSequenceTx(
  tx: DbQueryer,
  params: { scope: CutoverBusinessNumberScope; nextValue: number; actorId: number }
): Promise<{ scope: CutoverBusinessNumberScope; nextValue: number; activated: boolean }> {
  if (!CUTOVER_BUSINESS_NUMBER_SCOPES.has(params.scope)) throw new Error("Invalid cutover business number scope");
  if (!Number.isSafeInteger(params.nextValue) || params.nextValue <= 0) throw new Error("Invalid cutover business next value");
  if (!Number.isSafeInteger(params.actorId) || params.actorId <= 0) throw new Error("Invalid cutover business activation actor");

  const row = await tx.query<CutoverBusinessNumberRow>(
    `SELECT next_value::text AS next_value, active
       FROM public.cutover_business_number_sequences
      WHERE scope = $1
      FOR UPDATE`,
    [params.scope]
  );
  const current = row.rows[0];
  if (!current) throw new HttpError(503, "CUTOVER_NUMBERING_NOT_PREPARED", "La numérotation de bascule n'est pas préparée.");
  if (!/^\d+$/.test(current.next_value)) throw new Error(`Invalid configured ${params.scope} sequence value`);
  const currentNextValue = Number.parseInt(current.next_value, 10);
  if (!Number.isSafeInteger(currentNextValue) || currentNextValue <= 0) throw new Error(`Invalid configured ${params.scope} sequence value`);

  if (current.active) {
    if (currentNextValue !== params.nextValue) {
      throw new HttpError(409, "CUTOVER_NUMBERING_ALREADY_ACTIVE", "Cette numérotation est déjà active et ne peut pas être réinitialisée.");
    }
    return { scope: params.scope, nextValue: currentNextValue, activated: false };
  }
  if (params.nextValue < currentNextValue) {
    throw new HttpError(422, "CUTOVER_NUMBERING_CANNOT_DECREASE", "Le prochain numéro ne peut pas être inférieur à la proposition de bascule.");
  }

  if (params.scope === "BON_LIVRAISON") {
    // Only on explicit activation, while holding the policy row FOR UPDATE.
    // Include allocated but rolled-back numbers and imported historical BLs.
    const overlap = await tx.query<{ conflict: boolean }>(
      `SELECT (SELECT is_called AND last_value >= $1::bigint FROM public.bon_livraison_no_seq)
           OR EXISTS (
             SELECT 1 FROM public.bon_livraison
             WHERE substring(numero FROM '^BL-(?:[0-9]{2}-)?([0-9]+)$')::numeric >= $1::numeric
           ) AS conflict`,
      [params.nextValue]
    );
    if (overlap.rows[0]?.conflict !== false) {
      throw new HttpError(422, "CUTOVER_NUMBERING_CANNOT_DECREASE", "Un numéro de BL de cette série est déjà réservé. Choisissez un numéro supérieur au dernier numéro attribué.");
    }
  }

  await tx.query(
    `UPDATE public.cutover_business_number_sequences
        SET next_value = $2,
            active = TRUE,
            activated_at = now(),
            activated_by = $3,
            updated_at = now()
      WHERE scope = $1`,
    [params.scope, params.nextValue, params.actorId]
  );
  return { scope: params.scope, nextValue: params.nextValue, activated: true };
}

function normalizeSegment(value: string, field: string): string {
  const normalized = value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase()
    .replace(ASCII_SEGMENT, "");

  if (!normalized) {
    throw new HttpError(400, "INVALID_CODE_SEGMENT", `${field} is required to build the business code.`);
  }
  return normalized;
}

/**
 * Technical plan references often contain meaningful groups separated by
 * spaces, slashes or dashes (for example `170 25464 001`). Keep those groups
 * readable in business codes while normalising every separator to one dash.
 */
function normalizePlanReference(value: string): string {
  const normalized = value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase()
    .replace(ASCII_PLAN_SEPARATOR, "-")
    .replace(/^-+|-+$/g, "");

  if (!normalized) {
    throw new HttpError(400, "INVALID_CODE_SEGMENT", "Plan reference is required to build the business code.");
  }
  return normalized;
}

function normalizeClientSegment(value: string): string {
  const normalized = normalizeSegment(value, "Client").replace(/^CLI/, "");
  if (!normalized) {
    throw new HttpError(400, "INVALID_CLIENT_CODE", "Client code is invalid for business code generation.");
  }
  return /^\d+$/.test(normalized) ? normalized.padStart(3, "0") : normalized;
}

async function nextCodeValue(tx: DbQueryer, key: string): Promise<number> {
  const res = await tx.query<{ v: string }>(
    // `nextval` is deliberately non-transactional: a number consumed by a
    // failed create is never silently re-issued on the next attempt.
    `SELECT public.fn_next_issued_code_value($1)::bigint::text AS v`,
    [key]
  );
  const raw = res.rows[0]?.v;
  const n = typeof raw === "string" && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Failed to allocate code sequence for key '${key}'`);
  return n;
}

export async function requireClientCode(tx: DbQueryer, clientId: string): Promise<string> {
  const res = await tx.query<{ client_code: string | null }>(
    `SELECT client_code FROM public.clients WHERE client_id = $1 LIMIT 1`,
    [clientId]
  );
  const code = (res.rows[0]?.client_code ?? "").trim();
  if (!code) {
    throw new HttpError(400, "CLIENT_CODE_REQUIRED", "Code client manquant : impossible de générer un code.");
  }
  return code;
}

export function previewPieceTechniqueCode(input: {
  clientCode: string;
  planReference: string;
  indiceExterne: string;
  existingPieceCode?: string;
}): string {
  const knownSuffix = input.existingPieceCode?.match(/( (?:REP (?:0[1-9]|[1-9][0-9])|R[1-9][0-9]?))+$/)?.[0];
  // An external plan may itself end in R7. Only a previously issued piece
  // code establishes that the same ending is an inherited sub-piece suffix.
  const suffix = knownSuffix && input.planReference.endsWith(knownSuffix)
    ? knownSuffix
    : input.planReference.match(/( REP (?:0[1-9]|[1-9][0-9]))+$/)?.[0] ?? "";
  const planReference = suffix ? input.planReference.slice(0, -suffix.length) : input.planReference;
  return [
    normalizeClientSegment(input.clientCode),
    normalizePlanReference(planReference),
    normalizeSegment(input.indiceExterne, "External index"),
  ].join("-") + suffix;
}

export async function generatePieceTechniqueBusinessCode(
  tx: DbQueryer,
  input: { clientId?: string | null; clientCode?: string | null; planReference: string; indiceExterne: string; existingPieceCode?: string }
): Promise<string> {
  const clientCode = input.clientId ? await requireClientCode(tx, input.clientId) : input.clientCode;
  if (!clientCode) {
    throw new HttpError(400, "CLIENT_CODE_REQUIRED", "Client code is required to generate the technical piece code.");
  }
  return previewPieceTechniqueCode({
    clientCode,
    planReference: input.planReference,
    indiceExterne: input.indiceExterne,
    existingPieceCode: input.existingPieceCode,
  });
}

/** Allocated within the same transaction as the technical piece and its first revision. */
export async function allocateCrpPlanReference(tx: DbQueryer, date?: Date): Promise<string> {
  const year = businessYearInParis(date);
  const result = await tx.query<{ last_value: number }>(
    `INSERT INTO public.crp_piece_plan_counters AS counter (year_prefix, last_value)
     VALUES ($1, 1)
     ON CONFLICT (year_prefix) DO UPDATE SET last_value = counter.last_value + 1
     WHERE counter.last_value < 9999
     RETURNING last_value`,
    [year],
  );
  const number = result.rows[0]?.last_value;
  if (number === undefined) {
    throw new HttpError(409, "CRP_PLAN_COUNTER_EXHAUSTED", "La numérotation annuelle des plans CRP est épuisée.");
  }
  return year + pad(number, 4);
}

export function crpPieceBusinessCode(planReference: string, index: string): string {
  const root = planReference.slice(0, 6);
  const suffix = planReference.slice(6);
  return root + "-CRP-" + normalizeSegment(index, "Index") + suffix;
}

export function previewArticleCode(familyCode: string): string {
  return `ART-${normalizeSegment(familyCode, "Article family")}-000000`;
}

export async function generateArticleBusinessCode(tx: DbQueryer, familyCode: string): Promise<string> {
  const family = normalizeSegment(familyCode, "Article family");
  const seq = await nextCodeValue(tx, `ART:${family}`);
  return `ART-${family}-${pad(seq, 6)}`;
}

/**
 * Canonical, immutable snapshot code for a fabricated article.
 *
 * The identity is read from the linked technical piece at the instant the
 * article is created. An applicable technical version wins; a newly-created
 * technical piece has only a draft version, so the newest non-obsolete version
 * is used as an explicit fallback. The article code is never recalculated on
 * later technical revisions.
 */
export async function generateFabricatedArticleBusinessCode(
  tx: DbQueryer,
  pieceTechniqueId: string
): Promise<string> {
  const result = await tx.query<{
    piece_exists: boolean;
    client_code: string | null;
    plan_reference: string | null;
    indice: string | null;
    plan_version?: string | null; sans_version?: boolean;
  }>(
    `
      SELECT
        true AS piece_exists,
        CASE WHEN pt.commercial_scope = 'CRP' THEN 'CRP'
             ELSE COALESCE(NULLIF(btrim(c.client_code), ''), NULLIF(btrim(pt.code_client), '')) END AS client_code,
        COALESCE(pt.crp_plan_reference, v.plan_reference) AS plan_reference,
        COALESCE(NULLIF(btrim(v.indice_externe_original), ''), NULLIF(btrim(v.indice), '')) AS indice,
        v.plan_version,v.sans_version
      FROM public.pieces_techniques pt
      LEFT JOIN public.clients c ON c.client_id = pt.client_id
      LEFT JOIN LATERAL (
        SELECT
          pv.plan_reference,
          pv.indice,
          pv.indice_externe_original,
          pv.plan_version,pv.sans_version
        FROM public.piece_technique_versions pv
        WHERE pv.piece_technique_id = pt.id
          AND pv.statut <> 'OBSOLETE'
        ORDER BY
          CASE WHEN pv.statut = 'APPLICABLE' THEN 0 ELSE 1 END,
          pv.created_at DESC,
          pv.id DESC
        LIMIT 1
      ) v ON true
      WHERE pt.id = $1::uuid
        AND pt.deleted_at IS NULL
      LIMIT 1
    `,
    [pieceTechniqueId]
  );

  const source = result.rows[0];
  if (!source?.piece_exists) {
    throw new HttpError(400, "INVALID_PIECE_TECHNIQUE", "Pièce technique introuvable pour la codification de l'article fabriqué.");
  }
  if (!source.client_code?.trim()) {
    throw new HttpError(400, "CLIENT_CODE_REQUIRED", "Code client manquant sur la pièce technique : impossible de générer le code article fabriqué.");
  }
  if (!source.plan_reference?.trim()) {
    throw new HttpError(400, "PLAN_REFERENCE_REQUIRED", "Aucune version non obsolète avec référence plan n'est disponible pour cette pièce technique.");
  }
  if (!source.indice?.trim()) {
    throw new HttpError(400, "INDEX_REQUIRED", "Aucune version non obsolète avec indice n'est disponible pour cette pièce technique.");
  }

  const parts = [
    "ART",
    "FAB",
    normalizeClientSegment(source.client_code),
    normalizePlanReference(source.plan_reference),
    normalizeSegment(source.indice, "External index"),
  ];
  if (source.plan_version) parts.push("V"+source.plan_version.toUpperCase());

  // `articles.code` est un TEXT indexé et les références plan PT acceptent
  // volontairement jusqu'à 160 caractères. Ne pas introduire ici une limite
  // arbitraire plus courte que le contrat source.
  return parts.join("-");
}

export async function generateTransactionalBusinessCode(
  tx: DbQueryer,
  input: {
    prefix:
      | "DEV"
      | "CMD"
      | "AFF"
      | "OF"
      | "LOT"
      | "MVT"
      | "CQ"
      | "NC"
      | "CAPA"
      | "BL"
      | "FACT"
      | "BCF"
      // #228: plans de contrôle et dérogations qualité.
      | "PC"
      | "DER"
      // #229: exécutions métrologiques et dossiers d'analyse d'impact.
      | "MEX"
      | "MIA";
    date?: Date;
    width?: number;
  }
): Promise<string> {
  if (input.prefix === "BL") return generateBlCode(tx, input);
  const year = yearFromDate(input.date ?? new Date());
  const width =
    input.width ??
    (input.prefix === "DEV" || input.prefix === "CMD" || input.prefix === "AFF" || input.prefix === "BCF" ? 4 : 6);
  const seq = await nextCodeValue(tx, `${input.prefix}:${year}`);
  return `${input.prefix}-${year}-${pad(seq, width)}`;
}

export async function generateClientCode(tx: DbQueryer): Promise<string> {
  const n = await nextCodeValue(tx, "CLI");
  return `CLI-${pad(n, 3)}`;
}

export async function generateDevisCode(tx: DbQueryer, params: { client_id: string; date?: Date }): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "DEV", date: params.date });
}

export async function generateCommandeCode(tx: DbQueryer, params: { client_code: string; date?: Date }): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "CMD", date: params.date });
}

export async function generateAffaireCode(
  tx: DbQueryer,
  params: { type: "LIV"; client_code: string; date?: Date }
): Promise<string> {
  const configured = await nextActiveCutoverBusinessNumber(tx, "AFFAIRE_LIVRAISON");
  if (configured !== null) {
    return `AFF-LIV-${businessYearInParis(params.date ?? new Date())}-${pad(configured, 5)}`;
  }
  return generateTransactionalBusinessCode(tx, { prefix: "AFF", date: params.date });
}

export async function generatePieceTechniqueCode(
  _tx: DbQueryer,
  _params: { client_id: string; date?: Date }
): Promise<string> {
  throw new HttpError(400, "TECHNICAL_CODE_CONTEXT_REQUIRED", "Use plan reference and external index to generate a technical piece code.");
}

export async function generateOfCode(tx: DbQueryer, params: { date?: Date }): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "OF", date: params.date });
}

export async function generateFournisseurCode(tx: DbQueryer): Promise<string> {
  const seq = await nextCodeValue(tx, `FOU`);
  return `FOU-${pad(seq, 3)}`;
}

/** #165 — Physical machine: MCH-NNNNNN, allocated server-side in the creation transaction. */
export async function generateMachineCode(tx: DbQueryer): Promise<string> {
  const seq = await nextCodeValue(tx, "MCH");
  return `MCH-${pad(seq, 6)}`;
}

/**
 * #229 — Équipement de métrologie : MET-NNNNNN.
 *
 * Le code visible est alloué par le SERVEUR dans la transaction de création. Un
 * code proposé par l'interface n'est jamais retenu, et le code attribué est
 * ensuite immuable (trigger `fn_protect_metrologie_equipement_229`).
 */
export async function generateMetrologieEquipementCode(tx: DbQueryer): Promise<string> {
  const seq = await nextCodeValue(tx, "MET");
  return `MET-${pad(seq, 6)}`;
}

/**
 * Code de parc issu du registre métrologique historique (PC-01, ME-01...).
 * Le préfixe est un profil serveur, jamais une chaîne libre transmise par l'UI.
 */
export async function generateMetrologyProfileEquipmentCode(
  tx: DbQueryer,
  input: { prefix: string; minNextNumber: number }
): Promise<string> {
  const prefix = normalizeSegment(input.prefix, "Metrology profile");
  if (!Number.isSafeInteger(input.minNextNumber) || input.minNextNumber < 1) {
    throw new Error("Invalid metrology profile allocation floor");
  }
  for (let attempts = 0; attempts < 1000; attempts += 1) {
    const allocated = await nextCodeValue(tx, `MTR:${prefix}`);
    if (allocated < input.minNextNumber) continue;
    const code = `${prefix}-${pad(allocated, 2)}`;
    const exists = await tx.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM public.metrologie_equipements WHERE code = $1) AS exists",
      [code]
    );
    if (!exists.rows[0]?.exists) return code;
  }
  throw new Error(`Unable to allocate a free metrology profile code for '${prefix}'`);
}

/** #229 — Exécution métrologique (étalonnage/vérification) : MEX-AAAA-NNNNNN. */
export async function generateMetrologieExecutionCode(
  tx: DbQueryer,
  params?: { date?: Date }
): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "MEX", date: params?.date, width: 6 });
}

/** #229 — Dossier d'analyse d'impact métrologique : MIA-AAAA-NNNNN. */
export async function generateMetrologieImpactCode(
  tx: DbQueryer,
  params?: { date?: Date }
): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "MIA", date: params?.date, width: 5 });
}

/**
 * #210 — Finition de surface : FIN-NNNNNN.
 *
 * Le code visible est alloué par le SERVEUR dans la transaction de création ;
 * un code proposé par l'interface n'est jamais retenu, et le code attribué est
 * ensuite immuable (trigger `fn_protect_surface_finish_code_210`).
 */
export async function generateSurfaceFinishCode(tx: DbQueryer): Promise<string> {
  const seq = await nextCodeValue(tx, "FIN");
  return `FIN-${pad(seq, 6)}`;
}

/** #172 — Bon de commande fournisseur : BCF-AAAA-NNNN, alloué en transaction, immuable. */
export async function generateCommandeFournisseurCode(tx: DbQueryer, params?: { date?: Date }): Promise<string> {
  return generateTransactionalBusinessCode(tx, { prefix: "BCF", date: params?.date });
}

export async function generateArticleCode(_tx: DbQueryer): Promise<string> {
  throw new HttpError(400, "ARTICLE_FAMILY_REQUIRED", "Use an article family to generate an article code.");
}

// Display the local year, without changing or restarting the database
// counters. Keep int8 as text: Number() can collapse adjacent identifiers.
function logisticsReference(prefix: "BL" | "RF", value: string | undefined, date?: Date): string {
  if (!value || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new Error(`Invalid ${prefix} sequence value`);
  }
  return `${prefix}-${businessYearInParis(date)}-${value.padStart(6, "0")}`;
}

export async function generateBlCode(tx: DbQueryer, params?: { date?: Date }): Promise<string> {
  const configured = await nextActiveCutoverBusinessNumber(tx, "BON_LIVRAISON");
  if (configured !== null) return logisticsReference("BL", String(configured), params?.date);
  const res = await tx.query<{ n: string }>(`SELECT nextval('public.bon_livraison_no_seq')::text AS n`);
  return logisticsReference("BL", res.rows[0]?.n, params?.date);
}

export async function generateReceptionCode(tx: DbQueryer, params?: { date?: Date }): Promise<string> {
  const res = await tx.query<{ n: string }>(`SELECT nextval('public.reception_fournisseur_no_seq')::text AS n`);
  return logisticsReference("RF", res.rows[0]?.n, params?.date);
}

export async function generateNcCode(tx: DbQueryer): Promise<string> {
  const res = await tx.query<{ ref: string }>(`SELECT public.quality_generate_nc_reference()::text AS ref`);
  const ref = (res.rows[0]?.ref ?? "").trim();
  if (!ref) throw new Error("Failed to generate NC reference");
  return ref;
}

export async function generateCapCode(tx: DbQueryer): Promise<string> {
  const res = await tx.query<{ ref: string }>(`SELECT public.quality_generate_action_reference()::text AS ref`);
  const ref = (res.rows[0]?.ref ?? "").trim();
  if (!ref) throw new Error("Failed to generate CAP reference");
  return ref;
}
