BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '30s';

-- One table rewrite, preserving nulls, constraints and all references.
-- An unrestricted numeric followed by this check rejects excess precision without rounding.
DO $$
DECLARE
  old_count integer;
  new_count integer;
BEGIN
  SELECT count(*) FILTER (WHERE atttypid = 'integer'::regtype),
         count(*) FILTER (WHERE atttypid = 'numeric'::regtype AND atttypmod = -1)
    INTO old_count, new_count
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.articles_matiere'::regclass
    AND NOT attisdropped AND attname IN ('longueur_mm', 'longueur_unitaire_mm', 'largeur_mm', 'hauteur_mm', 'epaisseur_mm', 'diametre_mm', 'largeur_plat_mm', 'longueur_barre_source_mm', 'longueur_coupe_mm', 'longueur_brut_mm');
  IF old_count = 10 THEN
    ALTER TABLE public.articles_matiere
      ALTER COLUMN longueur_mm TYPE numeric USING longueur_mm::numeric,
      ALTER COLUMN longueur_unitaire_mm TYPE numeric USING longueur_unitaire_mm::numeric,
      ALTER COLUMN largeur_mm TYPE numeric USING largeur_mm::numeric,
      ALTER COLUMN hauteur_mm TYPE numeric USING hauteur_mm::numeric,
      ALTER COLUMN epaisseur_mm TYPE numeric USING epaisseur_mm::numeric,
      ALTER COLUMN diametre_mm TYPE numeric USING diametre_mm::numeric,
      ALTER COLUMN largeur_plat_mm TYPE numeric USING largeur_plat_mm::numeric,
      ALTER COLUMN longueur_barre_source_mm TYPE numeric USING longueur_barre_source_mm::numeric,
      ALTER COLUMN longueur_coupe_mm TYPE numeric USING longueur_coupe_mm::numeric,
      ALTER COLUMN longueur_brut_mm TYPE numeric USING longueur_brut_mm::numeric;
  ELSIF new_count <> 10 THEN
    RAISE EXCEPTION 'Unexpected articles_matiere dimensions. Run the preflight before retrying.';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'public.articles_matiere'::regclass
                   AND conname = 'articles_matiere_mm_precision') THEN
    ALTER TABLE public.articles_matiere ADD CONSTRAINT articles_matiere_mm_precision CHECK (
      (longueur_mm IS NULL OR (longueur_mm > 0 AND longueur_mm <= 2147483647 AND longueur_mm = trunc(longueur_mm, 3))) AND
      (longueur_unitaire_mm IS NULL OR (longueur_unitaire_mm > 0 AND longueur_unitaire_mm <= 2147483647 AND longueur_unitaire_mm = trunc(longueur_unitaire_mm, 3))) AND
      (largeur_mm IS NULL OR (largeur_mm > 0 AND largeur_mm <= 2147483647 AND largeur_mm = trunc(largeur_mm, 3))) AND
      (hauteur_mm IS NULL OR (hauteur_mm > 0 AND hauteur_mm <= 2147483647 AND hauteur_mm = trunc(hauteur_mm, 3))) AND
      (epaisseur_mm IS NULL OR (epaisseur_mm > 0 AND epaisseur_mm <= 2147483647 AND epaisseur_mm = trunc(epaisseur_mm, 3))) AND
      (diametre_mm IS NULL OR (diametre_mm > 0 AND diametre_mm <= 2147483647 AND diametre_mm = trunc(diametre_mm, 3))) AND
      (largeur_plat_mm IS NULL OR (largeur_plat_mm > 0 AND largeur_plat_mm <= 2147483647 AND largeur_plat_mm = trunc(largeur_plat_mm, 3))) AND
      (longueur_barre_source_mm IS NULL OR (longueur_barre_source_mm > 0 AND longueur_barre_source_mm <= 2147483647 AND longueur_barre_source_mm = trunc(longueur_barre_source_mm, 3))) AND
      (longueur_coupe_mm IS NULL OR (longueur_coupe_mm > 0 AND longueur_coupe_mm <= 2147483647 AND longueur_coupe_mm = trunc(longueur_coupe_mm, 3))) AND
      (longueur_brut_mm IS NULL OR (longueur_brut_mm > 0 AND longueur_brut_mm <= 2147483647 AND longueur_brut_mm = trunc(longueur_brut_mm, 3)))
    );
  END IF;
END $$;
COMMIT;
