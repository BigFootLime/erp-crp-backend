SELECT convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.pieces_techniques_operations'::regclass
  AND conname = 'pieces_techniques_operations_type_operation_check';

SELECT cf.code, cf.designation, rate.taux_horaire, rate.devise, rate.date_effet, rate.date_fin
FROM public.centres_frais cf
LEFT JOIN LATERAL (
  SELECT r.taux_horaire, r.devise, r.date_effet, r.date_fin
  FROM public.production_cost_center_rates r
  WHERE r.cf_id = cf.id AND r.taux_horaire = 40 AND r.devise = 'EUR'
    AND (r.date_fin IS NULL OR r.date_fin >= CURRENT_DATE)
  ORDER BY r.date_effet LIMIT 1
) rate ON true
WHERE cf.statut <> 'ARCHIVE' AND cf.archived_at IS NULL
  AND (
    upper(btrim(cf.code)) IN ('CF-MAIN-OEUVRE', 'CF-MATIERE-MO')
    OR regexp_replace(replace(upper(btrim(coalesce(cf.type_cf, ''))), 'Œ', 'OE'), '[^A-Z]', '', 'g') IN ('MAINOEUVRE', 'MAINDOEUVRE')
    OR regexp_replace(replace(upper(btrim(cf.designation)), 'Œ', 'OE'), '[^A-Z]', '', 'g') IN ('MAINOEUVRE', 'MAINDOEUVRE')
  )
ORDER BY cf.code;
