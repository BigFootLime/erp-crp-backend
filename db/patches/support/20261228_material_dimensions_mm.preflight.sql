SELECT current_database(), reltuples::bigint AS estimated_rows,
       pg_total_relation_size(oid) AS bytes, pg_get_userbyid(relowner) AS table_owner
FROM pg_catalog.pg_class WHERE oid = 'public.articles_matiere'::regclass;
SELECT attname, format_type(atttypid, atttypmod) AS current_type
FROM pg_catalog.pg_attribute WHERE attrelid = 'public.articles_matiere'::regclass
    AND NOT attisdropped AND attname IN ('longueur_mm', 'longueur_unitaire_mm', 'largeur_mm', 'hauteur_mm', 'epaisseur_mm', 'diametre_mm', 'largeur_plat_mm', 'longueur_barre_source_mm', 'longueur_coupe_mm', 'longueur_brut_mm')
ORDER BY attnum;
SELECT DISTINCT pg_describe_object(classid, objid, objsubid) AS dependency
FROM pg_catalog.pg_depend WHERE refobjid = 'public.articles_matiere'::regclass AND refobjsubid > 0
ORDER BY 1;
SELECT count(*) AS rows_before, sum(longueur_mm) AS longueur_mm,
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
