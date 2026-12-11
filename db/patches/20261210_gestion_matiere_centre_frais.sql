-- Keep DECOUPE as the stored operation type and machine-family key.
-- Frozen OF definitions, existing cost snapshots and explicit centres stay intact.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  cutting_id uuid;
  labour_id uuid;
  centre_id uuid;
  effective_on date;
  current_rate public.production_cost_center_rates%ROWTYPE;
  next_rate public.production_cost_center_rates%ROWTYPE;
  new_rate_id uuid;
BEGIN
  SELECT id INTO STRICT cutting_id FROM public.centres_frais
    WHERE upper(btrim(code)) = 'CF-DECOUPE' AND machine_family_code = 'DECOUPE';

  INSERT INTO public.centres_frais (code, designation, type_cf, machine_family_code, devise)
  SELECT 'CF-MATIERE-MO', 'Main-d’œuvre', 'MAIN_OEUVRE', 'DECOUPE', 'EUR'
  WHERE NOT EXISTS (SELECT 1 FROM public.centres_frais WHERE upper(btrim(code)) = 'CF-MATIERE-MO')
  ON CONFLICT DO NOTHING;

  SELECT id INTO STRICT labour_id FROM public.centres_frais
    WHERE upper(btrim(code)) = 'CF-MATIERE-MO'
      AND machine_family_code = 'DECOUPE' AND type_cf = 'MAIN_OEUVRE' AND devise = 'EUR';

  -- Preserve the amount and identity of prior rates, including rates referenced by OF.
  FOREACH centre_id IN ARRAY ARRAY[cutting_id, labour_id]
  LOOP
    PERFORM 1 FROM public.centres_frais WHERE id = centre_id FOR UPDATE;
    effective_on := CURRENT_DATE;
    IF EXISTS (
      SELECT 1 FROM public.production_cost_center_rates
      WHERE cf_id = centre_id AND date_effet = CURRENT_DATE
        AND (taux_horaire <> 40 OR devise <> 'EUR')
    ) THEN
      -- There can be only one rate for a given effective date.
      effective_on := CURRENT_DATE + 1;
    END IF;

    SELECT * INTO current_rate FROM public.production_cost_center_rates
    WHERE cf_id = centre_id AND date_effet <= effective_on
      AND (date_fin IS NULL OR date_fin >= effective_on)
    ORDER BY date_effet DESC LIMIT 1;
    IF current_rate.taux_horaire = 40 AND current_rate.devise = 'EUR' THEN
      CONTINUE;
    END IF;
    IF current_rate.date_effet = effective_on THEN
      RAISE EXCEPTION 'A conflicting rate is already scheduled for centre % on %', centre_id, effective_on;
    END IF;

    SELECT * INTO next_rate FROM public.production_cost_center_rates
    WHERE cf_id = centre_id AND date_effet > effective_on
    ORDER BY date_effet LIMIT 1;

    IF current_rate.id IS NOT NULL THEN
      UPDATE public.production_cost_center_rates
      SET date_fin = effective_on - 1
      WHERE id = current_rate.id;
    END IF;
    INSERT INTO public.production_cost_center_rates
      (cf_id, taux_horaire, devise, date_effet, date_fin, source, superseded_at, superseded_by)
    VALUES
      (centre_id, 40, 'EUR', effective_on, next_rate.date_effet - 1,
       'Demande métier du 11/12/2026',
       CASE WHEN next_rate.id IS NOT NULL THEN now() END, next_rate.id)
    RETURNING id INTO new_rate_id;
    IF current_rate.id IS NOT NULL THEN
      UPDATE public.production_cost_center_rates
      SET superseded_at = now(), superseded_by = new_rate_id
      WHERE id = current_rate.id;
    END IF;
  END LOOP;

  UPDATE public.pieces_techniques_operations
  SET cf_id = cutting_id
  WHERE type_operation = 'DECOUPE' AND cf_id IS NULL;
END $$;
