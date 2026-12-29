import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { isPrecutUnitRule, proposeMaterialConfiguration, type MaterialArticleDefaults } from "../../production/domain/material-configuration-proposal";
import { MATERIAL_ARTICLE_DEFAULTS_SQL } from "../../production/repository/material-configuration-defaults.repository";
import { evaluateOfPreparation, type PreparationOrder } from "../../production/repository/production-preparation.repository";
import type { AddAchatBodyDTO } from "../validators/pieces-techniques.validators";

/** The BOM stores a unit blank, never a fictitious DECOUPE link. The actual
 * machining assignment and reservation remain subject to OF confirmation. */
export async function assertPrecutPurchaseTx(tx:PoolClient, of:PreparationOrder, body:AddAchatBodyDTO) {
  const changed=()=>new HttpError(409,"PURCHASE_PRECUT_CHANGED","La gamme ou sa première phase a changé. Rechargez la préparation avant de choisir le brut.");
  if (!of.version_id || of.version_id!==body.piece_technique_version_id || of.statut!=="BROUILLON"
    || body.type_achat!=="MATIERE" || !body.article_id || body.gamme_operation_id || body.phase!=null) throw changed();
  const routing=(await tx.query<{id:string}>(`
    SELECT g.id::text FROM public.gammes g JOIN public.pieces_techniques_operations op ON op.gamme_id=g.id
    WHERE op.id=$1::uuid AND g.piece_technique_version_id=$2::uuid AND op.piece_technique_id=$3::uuid
    FOR UPDATE OF g`,[body.precut_operation_id,of.version_id,of.piece_technique_id])).rows[0];
  if (!routing) throw changed();
  await tx.query("SELECT id FROM public.pieces_techniques_operations WHERE gamme_id=$1::uuid ORDER BY id FOR SHARE",[routing.id]);
  const preparation=await evaluateOfPreparation(tx,of.id);
  const candidate=preparation.precut_candidate;
  if(!candidate || body.precut_operation_id!==candidate.id || routing.id!==preparation.gamme_id) throw changed();
  const raw=await tx.query(`SELECT 1 FROM public.articles a JOIN public.articles_matiere m ON m.article_id=a.id
    WHERE a.id=$1::uuid AND m.barre_a_decouper IS NOT TRUE FOR SHARE OF a,m`,[body.article_id]);
  const article=(await tx.query<MaterialArticleDefaults>(MATERIAL_ARTICLE_DEFAULTS_SQL,[[body.article_id]])).rows[0];
  const rule=proposeMaterialConfiguration({...body,unite_prix:body.unite_prix??null,longueur_mm:null},article,[],of.client_id).debitRule;
  if (raw.rows.length!==1 || !article?.active_material || article.source_bar_length_mm || !isPrecutUnitRule(rule)
    || body.quantite_pieces!==1 || body.longueur_mm!=null || body.quantite_brut_mm!=null
    || (article.client_proprietaire_id && article.client_proprietaire_id!==of.client_id)) {
    throw new HttpError(422,"PURCHASE_PRECUT_UNITS","Choisissez un brut à l’unité pour ce client, avec une pièce par brut.");
  }
  return {of_id:of.id, gamme_id:routing.id, precut_operation_id:candidate.id, phase:candidate.phase, article_id:article.id};
}
