import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"
import type { CreateCommandeBodyDTO } from "../validators/commande-fournisseur.validators"

/**
 * L’article de réception est celui du registre d’outillage. Un libellé,
 * un numéro tapé dans une note ou une référence fabricant ne suffisent pas.
 */
export async function resolveToolPurchaseTx(tx: PoolClient, body: CreateCommandeBodyDTO): Promise<CreateCommandeBodyDTO> {
  const request = body.tool_replenishment
  if (!request) return body
  const line = body.lignes[0]
  const need = line?.besoins?.[0]
  if (!body.idempotency_key || body.origine !== "MANUEL" || body.lignes.length !== 1 ||
      line.type !== "LIBRE_CONTROLEE" || !line.catalogue_id || line.article_id || line.of_id || line.affaire_id ||
      line.apply_catalogue_pricing || !line.unite || line.unite_stock || line.coef_conversion != null ||
      !Number.isInteger(line.quantite) || line.prix_unitaire_ht == null ||
      Number(line.prix_unitaire_ht.toFixed(4)) !== line.prix_unitaire_ht ||
      line.besoins.length !== 1 || need?.besoin_type !== "MANUEL" || need.of_id ||
      need.besoin_ref !== "OUTIL:" + request.id_outil || need.quantite_couverte !== line.quantite) {
    throw new HttpError(422,"TOOL_PURCHASE_INVALID","Vérifiez l’outil, l’offre, le prix et la quantité à commander.")
  }
  const available = await tx.query("SELECT to_regclass('public.outillage_tool_supplier_catalogue') IS NOT NULL AS enabled")
  if (!available.rows[0]?.enabled) {
    throw new HttpError(409,"TOOL_PURCHASE_UNAVAILABLE","Les offres d’outillage ne sont pas disponibles sur cette base. Ouvrez les commandes fournisseurs.")
  }
  const { rows: [offer] } = await tx.query<{article_id: string | null; unite: string | null}>(`
    SELECT c.article_id, c.unite
      FROM public.outillage_tool_supplier_catalogue link
      JOIN public.fournisseur_catalogue c ON c.id=link.catalogue_id
      JOIN public.fournisseurs f ON f.id=c.fournisseur_id
      JOIN public.fournisseur_domaine_lien d ON d.fournisseur_id=f.id AND d.domaine_code='outillage'
     WHERE link.id_outil=$1 AND c.id=$2 AND f.id=$3 AND c.actif AND c.type='OUTILLAGE'
       AND f.actif AND f.status NOT IN ('archive','inactif')
     FOR SHARE OF link,c,d,f`,[request.id_outil,line.catalogue_id,body.fournisseur_id])
  if (!offer) {
    throw new HttpError(409,"TOOL_PURCHASE_OFFER_CHANGED","L’offre a changé. Relisez les offres de cet outil avant de commander.")
  }
  const { rows: [article] } = await tx.query<{id:string;unite:string;eligible:boolean}>(`
    SELECT a.id, a.unite,
      (a.status='VALIDE' AND a.is_active AND a.archived_at IS NULL AND a.consumption_mode='UNIT'
       AND NOT a.stock_managed AND NOT a.lot_tracking
       AND EXISTS(SELECT 1 FROM public.article_category_link ac WHERE ac.article_id=a.id AND ac.category_code='consommable')) AS eligible
      FROM public.article_tool_links t JOIN public.articles a ON a.id=t.article_id
     WHERE t.tool_id=$1 FOR SHARE OF a,t`, [request.id_outil])
  if (Boolean(article) !== request.article_linked || (article && !article.eligible) ||
      (offer.article_id && offer.article_id !== article?.id)) {
    throw new HttpError(409,"TOOL_PURCHASE_ARTICLE_CHANGED","Vérifiez l’article associé à cet outil et à l’offre, puis rouvrez le réapprovisionnement.")
  }
  // Une offre sans article peut être préparée en brouillon. Aucune
  // correspondance d’unité ni association de stock n’est inventée.
  if (!article) return body
  const unit = line.unite.trim().toLowerCase()
  if (!unit || unit !== article.unite?.trim().toLowerCase() ||
      (offer.unite?.trim() && unit !== offer.unite.trim().toLowerCase())) {
    throw new HttpError(422,"TOOL_PURCHASE_UNIT_MISMATCH","Les unités de l’offre et de l’article diffèrent. Vérifiez le conditionnement avant de commander.")
  }
  return {
    ...body,
    lignes: [{ ...line, type: "ARTICLE", article_id: article.id, unite_stock: article.unite, coef_conversion: 1 }],
  }
}
