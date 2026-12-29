-- No change to a custom template, inactive or non-standard family.
SELECT count(*) AS eligible_families
FROM public.surface_finish_families
WHERE legacy_code = 'ANODISATION'
  AND is_active
  AND NULLIF(btrim(commentaire_template), '') IS NULL;
