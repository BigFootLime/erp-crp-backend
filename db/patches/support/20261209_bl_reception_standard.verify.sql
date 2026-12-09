DO $$
BEGIN
  IF NOT COALESCE((SELECT count(*) = 2 AND bool_and(convalidated)
   FROM pg_constraint
   WHERE (conrelid = 'public.quality_delivery_dossier_versions'::regclass
          AND conname = 'quality_delivery_dossier_release_source_ck')
      OR (conrelid = 'public.bon_livraison_pack_versions'::regclass
          AND conname = 'bon_livraison_pack_quality_source_ck')), false)
  OR NOT COALESCE((SELECT count(*) = 2 AND bool_and(NOT attnotnull)
       FROM pg_attribute
       WHERE attrelid = 'public.quality_delivery_dossier_versions'::regclass
         AND attname IN ('policy_id', 'policy_sha256') AND NOT attisdropped), false) THEN
    RAISE EXCEPTION 'Les contraintes de libération standard des BL ne sont pas prêtes.';
  END IF;
END $$;

SELECT true AS delivery_standard_release_ready;
