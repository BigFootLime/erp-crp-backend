SELECT count(*) AS missing_template
FROM public.surface_finish_families
WHERE legacy_code = 'ANODISATION'
  AND is_active
  AND NULLIF(btrim(commentaire_template), '') IS NULL;
