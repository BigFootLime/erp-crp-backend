DO $$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = 'public.articles_matiere'::regclass
    AND NOT attisdropped AND attname IN ('longueur_mm', 'longueur_unitaire_mm', 'largeur_mm', 'hauteur_mm', 'epaisseur_mm', 'diametre_mm', 'largeur_plat_mm', 'longueur_barre_source_mm', 'longueur_coupe_mm', 'longueur_brut_mm')
          AND atttypid='numeric'::regtype AND atttypmod = -1) <> 10 OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid='public.articles_matiere'::regclass
      AND conname='articles_matiere_mm_precision' AND convalidated
  ) THEN RAISE EXCEPTION 'Invalid dimensions contract'; END IF;
END $$;
SELECT count(*) AS rows_after, sum(longueur_mm) AS longueur_mm,
       sum(longueur_unitaire_mm) AS longueur_unitaire_mm,
       sum(largeur_mm) AS largeur_mm,
       sum(hauteur_mm) AS hauteur_mm,
       sum(epaisseur_mm) AS epaisseur_mm,
       sum(diametre_mm) AS diametre_mm,
       sum(largeur_plat_mm) AS largeur_plat_mm,
       sum(longueur_barre_source_mm) AS longueur_barre_source_mm,
       sum(longueur_coupe_mm) AS longueur_coupe_mm,
       sum(longueur_brut_mm) AS longueur_brut_mm
FROM public.articles_matiere;
