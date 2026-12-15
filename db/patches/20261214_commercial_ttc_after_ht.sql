-- REC-1412-C01 A-002 and A-042. The legacy expression multiplies the
-- unrounded amount by the tax factor. Keep every stored historic cent.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.cerp_line_ttc_after_ht_1412()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  ht numeric;
BEGIN
  -- PostgreSQL populates a generated total_ht AFTER BEFORE triggers.
  -- Recompute the same numeric(…,2) rather than reading NEW.total_ht.
  IF TG_OP='UPDATE' AND
     ROW(NEW.quantite,NEW.prix_unitaire_ht,NEW.remise_ligne,NEW.taux_tva)
     IS NOT DISTINCT FROM ROW(OLD.quantite,OLD.prix_unitaire_ht,OLD.remise_ligne,OLD.taux_tva) THEN
    NEW.total_ttc := OLD.total_ttc;
  ELSE
    ht := round(NEW.quantite * NEW.prix_unitaire_ht * (1 - coalesce(NEW.remise_ligne,0)/100.0),2);
    NEW.total_ttc := round(ht * (1 + coalesce(NEW.taux_tva,0)/100.0),2);
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  target regclass;
  expr text;
  kind text;
  expected constant text := '(((quantite * prix_unitaire_ht) * ((1)::numeric - (remise_ligne / 100.0))) * ((1)::numeric + (taux_tva / 100.0)))';
BEGIN
  FOREACH target IN ARRAY ARRAY['public.commande_ligne'::regclass,'public.devis_ligne'::regclass] LOOP
    SELECT a.attgenerated,pg_get_expr(d.adbin,d.adrelid) INTO STRICT kind,expr
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=target AND a.attname='total_ttc' AND NOT a.attisdropped;
    -- The API already calculates ordinary columns. Restrict the change to
    -- the known historic expression and refuse a different installation.
    IF kind='' THEN CONTINUE; END IF;
    IF kind<>'s' OR expr IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'Unexpected total_ttc expression on %, review before migration',target;
    END IF;
    -- DROP EXPRESSION retains data and the column identity. No new table heap.
    EXECUTE format('ALTER TABLE %s ALTER COLUMN total_ttc DROP EXPRESSION',target);
    EXECUTE format('CREATE TRIGGER cerp_line_ttc_after_ht_1412
      BEFORE INSERT OR UPDATE OF quantite,prix_unitaire_ht,remise_ligne,taux_tva,total_ttc ON %s
      FOR EACH ROW EXECUTE FUNCTION public.cerp_line_ttc_after_ht_1412()',target);
  END LOOP;
END $$;
COMMIT;
