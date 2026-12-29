import { compatibleSubcontractVersionsSql } from "../../subcontract/subcontract-version.sql";
import { OPERATION_PURCHASES_FROM_SQL } from "./operation-purchases.sql";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { computeAchat } from "../../pieces-techniques/domain/purchase-pricing";
import { addAchatTx, type AuditContext } from "../../pieces-techniques/repository/pieces-techniques.repository";
import { linkPurchaseOperationTx } from "../../pieces-techniques/repository/purchase-operation-link.repository";
import { addAchatSchema } from "../../pieces-techniques/validators/pieces-techniques.validators";
import type { SubcontractPurchase } from "../validators/gammes.validators";

type Context = { piece_technique_id: string; piece_technique_version_id: string };

export async function attachSubcontractTx(
  tx: PoolClient, gamme: Context, operationId: string, operationType: string | null | undefined,
  selection: SubcontractPurchase | undefined, audit: AuditContext
) {
  if (!selection) return undefined;
  if (operationType !== "SOUS_TRAITANCE") {
    throw new HttpError(422, "SUBCONTRACT_OPERATION_REQUIRED", "Choisissez une phase de sous-traitance pour cet article.");
  }
  const { piece_technique_id: pieceId, piece_technique_version_id: version } = gamme;
  const article = (await tx.query<{code: string; designation: string; unite: string | null}>(`
    SELECT a.code, a.designation, a.unite FROM public.articles a
    JOIN public.article_category_link c ON c.article_id=a.id AND c.category_code='sous_traitance'
    JOIN public.article_subcontract_definition d ON d.article_id=a.id
    WHERE a.id=$1 AND d.piece_technique_id=$2 AND d.piece_technique_version_id IN (${compatibleSubcontractVersionsSql("$3")})
      AND a.article_category='achat' AND a.is_active FOR UPDATE OF d FOR SHARE OF a,c`,
    [selection.article_id, pieceId, version])).rows[0];
  if (!article) {
    throw new HttpError(422, "PURCHASE_ARTICLE_INCOMPATIBLE", "Choisissez un article de sous-traitance de cette pièce et du même indice.");
  }

  if (selection.kind === "EXISTING") {
    // Une ligne déjà rattachée ne doit jamais changer de phase par effet de bord.
    const line = await tx.query(`
      SELECT 1 FROM public.pieces_techniques_achats
      WHERE id=$1 AND piece_technique_id=$2 AND piece_technique_version_id=$3
        AND type_achat='SOUS_TRAITANCE' AND article_id=$4 AND gamme_operation_id IS NULL
      FOR UPDATE`, [selection.line_id, pieceId, version, selection.article_id]);
    if (line.rowCount !== 1) {
      throw new HttpError(409, "PURCHASE_LINK_CHANGED", "Cette ligne a changé ou est déjà rattachée. Rechargez la nomenclature d’achat.");
    }
    await linkPurchaseOperationTx(tx, { pieceId, lineId: selection.line_id, operationId, actorId: audit.user_id });
    return { kind:selection.kind, line_id:selection.line_id, article_id:selection.article_id };
  }

  const duplicate = await tx.query(`
    SELECT 1 FROM public.pieces_techniques_achats p
    WHERE p.piece_technique_id=$1 AND p.piece_technique_version_id=$2 AND p.article_id=$3
      AND p.type_achat='SOUS_TRAITANCE' AND (p.gamme_operation_id IS NULL OR EXISTS (
        SELECT 1 FROM public.pieces_techniques_operations o WHERE o.id=$4 AND EXISTS (
          SELECT 1 ${OPERATION_PURCHASES_FROM_SQL} AND purchase.id=p.id)))
    LIMIT 1`, [pieceId, version, selection.article_id, operationId]);
  if (duplicate.rowCount) {
    throw new HttpError(409, "PURCHASE_ALREADY_PRESENT", "Cet article figure déjà dans la nomenclature. Sélectionnez sa ligne d’achat.");
  }
  const purchase = addAchatSchema.parse({body:{
    type_achat:"SOUS_TRAITANCE", piece_technique_version_id:version,
    article_id:selection.article_id, gamme_operation_id:operationId,
    nom:article.code, designation:article.designation, unite_prix:article.unite,
    quantite:selection.quantity, prix:selection.unit_price, pu_achat:selection.unit_price,
  }}).body;
  const created = await addAchatTx(tx, pieceId, {...purchase, ...computeAchat(purchase)}, audit);
  if (!created?.id || created.gamme_operation_id !== operationId) {
    throw new HttpError(409, "PURCHASE_LINK_CHANGED", "Rechargez la gamme et sélectionnez de nouveau la pièce.");
  }
  return { kind:selection.kind, line_id:created.id, article_id:selection.article_id };
}
