import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { readSubcontractPlanTx } from "../../subcontract/subcontract-plan.repository";
import { subcontractPlanReference, type PlanIdentity } from "../../subcontract/subcontract-purchase-defaults";
import type { SubcontractDefinition } from "../validators/subcontract-definition";

const codeSegment = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function subcontractArticleCode(familyCode: string, reference: string, index: string) {
  const family = codeSegment(familyCode), piece = codeSegment(reference), revision = codeSegment(index);
  const pieceAndRevision = piece.endsWith("-" + revision) ? piece : [piece, revision].join("-");
  const code = ["ST", family, pieceAndRevision].join("-");
  if (!family || !piece || !revision || code.length > 80) {
    throw new HttpError(422, "SUBCONTRACT_ARTICLE_CODE_INVALID",
      "La famille, la référence de pièce et son indice doivent former un code article de 80 caractères maximum.");
  }
  return code;
}

type TechnicalIdentity = PlanIdentity & { designation: string; reference: string };
async function readTechnicalIdentity(tx: PoolClient, definition: SubcontractDefinition): Promise<TechnicalIdentity> {
  const row = (await tx.query<TechnicalIdentity>(
    `SELECT p.designation,p.code_piece AS "pieceCode",v.plan_reference AS "versionPlan",COALESCE(NULLIF(trim(v.code_metier),''),p.code_piece) AS reference,
       COALESCE(NULLIF(trim(v.indice_externe_original),''),v.indice) AS indice
     FROM public.pieces_techniques p JOIN public.piece_technique_versions v ON v.piece_technique_id=p.id
     WHERE p.id=$1::uuid AND v.id=$2::uuid FOR SHARE OF p,v`,
    [definition.piece_technique_id,definition.piece_technique_version_id]
  )).rows[0];
  if (!row) throw new HttpError(422, "SUBCONTRACT_DEFINITION_INVALID",
    "Sélectionnez une pièce et un indice cohérents pour cet article de sous-traitance.");
  return row;
}

const standardFamilyLabels: Readonly<Record<string, string>> = { DECOUPE: "Découpe", USINAGE: "Usinage" };
export async function resolveNewSubcontractIdentity(tx: PoolClient, family: string, definition: SubcontractDefinition) {
  const technical = await readTechnicalIdentity(tx, definition);
  const existingFamily = (await tx.query<{ designation: string; is_active: boolean }>(
    "SELECT designation,is_active FROM public.articles_achat_families WHERE code=$1 FOR SHARE",
    [family],
  )).rows[0];
  if ((!existingFamily && !standardFamilyLabels[family]) || existingFamily?.is_active === false) {
    throw new HttpError(422, "SUBCONTRACT_FAMILY_UNAVAILABLE", "Sélectionnez une famille de sous-traitance active.");
  }
  return {
    code: subcontractArticleCode(family, technical.reference, technical.indice),
    designation: technical.designation,
    familyLabel: existingFamily?.designation ?? standardFamilyLabels[family],
  };
}

export async function syncSubcontractDefinitionTx(
  tx: PoolClient, id: string, definition: SubcontractDefinition | undefined, userId: number | null,
) {
  if (definition === undefined) return;
  const context = (await tx.query<{
    code: string; family_code: string; family_label: string;
    prior_piece_id: string | null; prior_piece_version_id: string | null; prior_plan_id: string | null; prior_plan_reference: string | null;
  }>(
    `SELECT a.code,a.family_code,f.designation AS family_label,
       d.piece_technique_id::text AS prior_piece_id,d.piece_technique_version_id::text AS prior_piece_version_id,
       d.plan_document_version_id::text AS prior_plan_id,d.plan_reference AS prior_plan_reference
     FROM public.articles a JOIN public.article_category_link c ON c.article_id=a.id AND c.category_code='sous_traitance'
     JOIN public.articles_achat_families f ON f.code=a.family_code
     LEFT JOIN public.article_subcontract_definition d ON d.article_id=a.id
     WHERE a.id=$1::uuid AND a.article_category='achat'`, [id],
  )).rows[0];
  if (!context) throw new HttpError(422, "SUBCONTRACT_DEFINITION_INVALID",
    "Sélectionnez une pièce et un indice cohérents pour cet article de sous-traitance.");
  const technical = await readTechnicalIdentity(tx, definition);
  if (context.code.startsWith("ST-") && context.prior_piece_id && (
    context.prior_piece_id !== definition.piece_technique_id ||
    context.prior_piece_version_id !== definition.piece_technique_version_id ||
    context.code !== subcontractArticleCode(context.family_code, technical.reference, technical.indice)
  )) throw new HttpError(409, "SUBCONTRACT_ARTICLE_IDENTITY_FROZEN",
    "La référence, l’indice et la famille de l’article sont figés. Créez un nouvel article pour une autre prestation.");
  const planVersionId = definition.plan_document_version_id ?? (
    context.prior_piece_version_id === definition.piece_technique_version_id ? context.prior_plan_id : null
  );
  if (planVersionId) {
    await readSubcontractPlanTx(tx, { pieceVersionId: definition.piece_technique_version_id, versionId: planVersionId });
  }
  await tx.query(
    `INSERT INTO public.article_subcontract_definition(article_id,piece_technique_id,piece_technique_version_id,
       family_label,description,material_provider,plan_reference,comment,updated_by,plan_document_version_id,lead_time_days,lead_time_basis)
     VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10::uuid,$11,$12)
     ON CONFLICT(article_id) DO UPDATE SET piece_technique_id=EXCLUDED.piece_technique_id,
       piece_technique_version_id=EXCLUDED.piece_technique_version_id,family_label=EXCLUDED.family_label,
       description=EXCLUDED.description,material_provider=EXCLUDED.material_provider,plan_reference=EXCLUDED.plan_reference,
       comment=EXCLUDED.comment,updated_at=now(),updated_by=EXCLUDED.updated_by,plan_document_version_id=EXCLUDED.plan_document_version_id,
       lead_time_days=CASE WHEN $13 THEN EXCLUDED.lead_time_days ELSE article_subcontract_definition.lead_time_days END,
       lead_time_basis=CASE WHEN $13 THEN EXCLUDED.lead_time_basis ELSE article_subcontract_definition.lead_time_basis END`,
    [id,definition.piece_technique_id,definition.piece_technique_version_id,context.family_label,
      definition.description,definition.material_provider,
      subcontractPlanReference(technical, definition.plan_reference,
        context.prior_piece_version_id === definition.piece_technique_version_id ? context.prior_plan_reference : null),
      definition.comment??null,userId,planVersionId,definition.lead_time_days??null,definition.lead_time_basis??null,
      definition.lead_time_days!==undefined],
  );
}
