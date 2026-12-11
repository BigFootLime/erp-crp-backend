DO $$
BEGIN
  IF (
    SELECT count(*) FROM public.centres_frais cf
    WHERE upper(btrim(cf.code)) IN ('CF-DECOUPE', 'CF-MATIERE-MO')
      AND EXISTS (
        SELECT 1 FROM public.production_cost_center_rates r
        WHERE r.cf_id = cf.id AND r.taux_horaire = 40 AND r.devise = 'EUR'
          AND ((r.date_effet <= CURRENT_DATE AND (r.date_fin IS NULL OR r.date_fin >= CURRENT_DATE))
            OR (r.date_effet = CURRENT_DATE + 1 AND EXISTS (
              SELECT 1 FROM public.production_cost_center_rates prior
              WHERE prior.cf_id = cf.id AND prior.date_effet = CURRENT_DATE AND prior.date_fin = CURRENT_DATE
                AND prior.superseded_by = r.id
            )))
      )
  ) <> 2 THEN
    RAISE EXCEPTION 'Gestion matière: il manque un tarif de 40 EUR/h';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.pieces_techniques_operations
    WHERE type_operation = 'DECOUPE' AND cf_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Gestion matière: une phase de découpe ne possède pas de centre';
  END IF;
END $$;

SELECT cf.code, r.taux_horaire, r.devise, r.date_effet, r.date_fin
FROM public.centres_frais cf
JOIN public.production_cost_center_rates r ON r.cf_id = cf.id
WHERE upper(btrim(cf.code)) IN ('CF-DECOUPE', 'CF-MATIERE-MO')
  AND r.date_effet <= CURRENT_DATE + 1
  AND (r.date_fin IS NULL OR r.date_fin >= CURRENT_DATE)
ORDER BY cf.code, r.date_effet;
