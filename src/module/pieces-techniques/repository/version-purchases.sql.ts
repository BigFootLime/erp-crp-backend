/**
 * A new purchase may already refer to a phase created while preparing an OF.
 * Prefer the released route. Resume a direct working copy only for a new
 * operation which the release cannot supply. Its header stays locked while
 * the caller duplicates it into a separate draft, never auto-published.
 */
export const WORKING_ROUTE_WITH_NEW_PURCHASE_SQL = `
  SELECT draft.id::text FROM public.gammes draft
  WHERE draft.piece_technique_version_id=$1::uuid AND draft.source_gamme_id=$2::uuid
    AND draft.statut IN ('BROUILLON','EN_VALIDATION') AND NOT draft.is_current
    AND EXISTS (
      SELECT 1 FROM public.pieces_techniques_achats p
      JOIN public.pieces_techniques_operations phase ON phase.id=p.gamme_operation_id
      WHERE p.piece_technique_version_id=$1::uuid AND phase.gamme_id=draft.id
        AND NOT EXISTS (
          SELECT 1 FROM public.pieces_techniques_operations published
          WHERE published.gamme_id=$2::uuid AND
            COALESCE(published.gamme_source_operation_id,published.id)=COALESCE(phase.gamme_source_operation_id,phase.id)))
  ORDER BY draft.id FOR SHARE OF draft
`

/** Copy purchase values and remap their operation/finish links to the working dossier. */
export const COPY_VERSION_PURCHASES_SQL = `
  WITH sources AS MATERIALIZED (
    SELECT p.*, gen_random_uuid() AS new_id FROM public.pieces_techniques_achats p
    WHERE piece_technique_id = $1::uuid AND piece_technique_version_id = $3::uuid
  ), inserted AS (
    INSERT INTO public.pieces_techniques_achats (
      id, piece_technique_id, piece_technique_version_id, phase, famille_piece_id,
      nom, designation, designation_2, designation_3, article_id, alternative_article_ids,
      fournisseur_id, fournisseur_nom, fournisseur_code,
      quantite, quantite_brut_mm, longueur_mm, coefficient_chute, planned_blank_count, usable_blank_count, quantite_pieces,
      prix_par_quantite, tarif, prix, unite_prix, pu_achat, tva_achat, forfait_ht, minimum_facturation_ht,
      total_achat_ht, total_achat_ttc, type_achat, gamme_id, gamme_operation_id
    )
    SELECT new_id, piece_technique_id, $2::uuid,
           CASE WHEN gamme_operation_id IS NULL THEN phase ELSE
             (SELECT op.phase FROM public.pieces_techniques_operations op
              WHERE op.id=($4::jsonb->>sources.gamme_operation_id::text)::uuid AND op.gamme_id=$5::uuid)
           END, famille_piece_id,
           nom, designation, designation_2, designation_3, article_id, alternative_article_ids,
           fournisseur_id, fournisseur_nom, fournisseur_code,
           quantite, quantite_brut_mm, longueur_mm, coefficient_chute, planned_blank_count, usable_blank_count, quantite_pieces,
           prix_par_quantite, tarif, prix, unite_prix, pu_achat, tva_achat, forfait_ht, minimum_facturation_ht,
           total_achat_ht, total_achat_ttc, type_achat,
           CASE WHEN gamme_id IS NOT NULL THEN $5::uuid ELSE NULL END,
           ($4::jsonb->>gamme_operation_id::text)::uuid
    FROM sources
    RETURNING id
  )
  SELECT sources.id::text AS old_id, inserted.id::text AS new_id
  FROM sources JOIN inserted ON inserted.id=sources.new_id
`
