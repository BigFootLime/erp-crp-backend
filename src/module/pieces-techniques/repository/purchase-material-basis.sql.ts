export type MaterialCostBasis = 'CUSTOMER_SUPPLIED' | 'CHECK_OWNERSHIP' | 'CHECK_VALUE';

// Shared read projection for the current technical BOM and its cost estimate.
// Do not derive the ownership of a historical snapshot from today's catalogue.
export const purchaseMaterialBasisSql = `CASE WHEN pieces_techniques_achats.type_achat = 'MATIERE' THEN (
  SELECT CASE
    WHEN m.client_proprietaire_id IS NULL AND upper(m.family_code) NOT IN ('BRUTCL','BRUT-CL','BRUT-CLIENT') THEN NULL
    WHEN NULLIF(btrim(m.client_proprietaire_id),'') IS NULL OR m.client_proprietaire_id IS DISTINCT FROM p.client_id THEN 'CHECK_OWNERSHIP'
    WHEN pieces_techniques_achats.fournisseur_id IS NOT NULL
      OR COALESCE(pieces_techniques_achats.pu_achat,0) <> 0 OR COALESCE(pieces_techniques_achats.prix,0) <> 0
      OR COALESCE(pieces_techniques_achats.forfait_ht,0) <> 0 OR COALESCE(pieces_techniques_achats.minimum_facturation_ht,0) <> 0
      OR COALESCE(pieces_techniques_achats.total_achat_ht,0) <> 0 THEN 'CHECK_VALUE'
    ELSE 'CUSTOMER_SUPPLIED'
  END
  FROM public.articles_matiere m
  JOIN public.pieces_techniques p ON p.id=pieces_techniques_achats.piece_technique_id
  WHERE m.article_id=pieces_techniques_achats.article_id
) END`;
