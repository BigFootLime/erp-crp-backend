-- Keep existing operations and frozen OF costs. Version the labour rate per centre.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

INSERT INTO public.centres_frais (code, designation, type_cf, devise)
VALUES ('CF-MAIN-OEUVRE', 'Main-d’œuvre', 'MAIN_OEUVRE', 'EUR')
ON CONFLICT DO NOTHING;

DO $$
DECLARE
  centre_id uuid;
  effective_on date;
  current_rate public.production_cost_center_rates%ROWTYPE;
  next_rate public.production_cost_center_rates%ROWTYPE;
  new_rate_id uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.centres_frais
    WHERE upper(btrim(code)) = 'CF-MAIN-OEUVRE' AND statut = 'ACTIF'
      AND machine_family_code IS NULL AND devise = 'EUR'
  ) THEN
    RAISE EXCEPTION 'The active CF-MAIN-OEUVRE cost centre must use EUR and have no machine family';
  END IF;

  FOR centre_id IN
    SELECT id FROM public.centres_frais
    WHERE statut <> 'ARCHIVE' AND archived_at IS NULL
      AND (
        upper(btrim(code)) IN ('CF-MAIN-OEUVRE', 'CF-MATIERE-MO')
        OR regexp_replace(replace(upper(btrim(coalesce(type_cf, ''))), 'Œ', 'OE'), '[^A-Z]', '', 'g') IN ('MAINOEUVRE', 'MAINDOEUVRE')
        OR regexp_replace(replace(upper(btrim(designation)), 'Œ', 'OE'), '[^A-Z]', '', 'g') IN ('MAINOEUVRE', 'MAINDOEUVRE')
      )
    ORDER BY id
    FOR UPDATE
  LOOP
    effective_on := CURRENT_DATE;
    -- Preserve rates effective on the same day and already recorded future rates.
    WHILE EXISTS (
      SELECT 1 FROM public.production_cost_center_rates
      WHERE cf_id = centre_id AND date_effet = effective_on
        AND (taux_horaire <> 40 OR devise <> 'EUR')
    ) LOOP
      effective_on := effective_on + 1;
    END LOOP;

    SELECT * INTO current_rate FROM public.production_cost_center_rates
    WHERE cf_id = centre_id AND date_effet <= effective_on
      AND (date_fin IS NULL OR date_fin >= effective_on)
    ORDER BY date_effet DESC LIMIT 1;
    IF current_rate.taux_horaire = 40 AND current_rate.devise = 'EUR' THEN
      CONTINUE;
    END IF;

    SELECT * INTO next_rate FROM public.production_cost_center_rates
    WHERE cf_id = centre_id AND date_effet > effective_on
    ORDER BY date_effet LIMIT 1;

    IF current_rate.id IS NOT NULL THEN
      UPDATE public.production_cost_center_rates SET date_fin = effective_on - 1
      WHERE id = current_rate.id;
    END IF;
    INSERT INTO public.production_cost_center_rates
      (cf_id, taux_horaire, devise, date_effet, date_fin, source, superseded_at, superseded_by)
    VALUES (centre_id, 40, 'EUR', effective_on, next_rate.date_effet - 1,
      'Demande métier du 11/12/2026 — tarif Main-d’œuvre',
      CASE WHEN next_rate.id IS NOT NULL THEN now() END, next_rate.id)
    RETURNING id INTO new_rate_id;

    IF current_rate.id IS NOT NULL THEN
      UPDATE public.production_cost_center_rates
      SET superseded_at = now(), superseded_by = new_rate_id
      WHERE id = current_rate.id;
    END IF;
  END LOOP;
END $$;

ALTER TABLE public.pieces_techniques_operations
  DROP CONSTRAINT pieces_techniques_operations_type_operation_check,
  ADD CONSTRAINT pieces_techniques_operations_type_operation_check
  CHECK (type_operation IS NULL OR type_operation IN
    ('TOURNAGE','FRAISAGE','DECOUPE','REPRISE','ASSEMBLAGE','MONTAGE','CONTROLE',
     'LAVAGE','MICROBILLAGE','POLISSAGE','GRAVURE_LASER','SOUS_TRAITANCE','EMBALLAGE','AUTRE')) NOT VALID;
ALTER TABLE public.pieces_techniques_operations
  VALIDATE CONSTRAINT pieces_techniques_operations_type_operation_check;
