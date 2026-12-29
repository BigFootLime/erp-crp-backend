BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- One range per physical lot, across all positions, including retired bars.
-- Keep unnumbered legacy lot references intact. Only their bar series receives an MP prefix.
LOCK TABLE public.lots, public.stock_lot_code_counters, public.stock_received_bar_counters,
  public.stock_material_bars IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.stock_received_bar_counters ADD COLUMN IF NOT EXISTS material_code text
  CHECK (material_code ~ '^MP-[0-9]{4,}$');
CREATE UNIQUE INDEX IF NOT EXISTS stock_bar_prefix_uq ON public.stock_received_bar_counters(material_code)
  WHERE material_code IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.stock_lot_code_counters WHERE singleton) OR NOT EXISTS (
    SELECT FROM pg_trigger WHERE tgrelid='public.stock_material_bars'::regclass
      AND tgname='stock_material_bar_receipt_code_immutable' AND tgenabled='O'
  ) THEN RAISE EXCEPTION 'Missing stock lot numbering prerequisite'; END IF;
  IF EXISTS (SELECT FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
      JOIN public.lots l ON l.id=b.lot_id LEFT JOIN public.stock_received_bar_counters c ON c.lot_id=l.id
      WHERE bar.receipt_bar_code IS NOT NULL AND split_part(bar.receipt_bar_code,'-',1)||'-'||split_part(bar.receipt_bar_code,'-',2)
        IS DISTINCT FROM coalesce(c.material_code,l.lot_code))
    THEN RAISE EXCEPTION 'A bar is outside the material series of its lot'; END IF;
END $$;

UPDATE public.stock_lot_code_counters SET last_material_number=greatest(last_material_number,
  (SELECT max(substring(upper(trim(lot_code)) FROM 4)::bigint) FROM public.lots WHERE upper(trim(lot_code)) ~ '^MP-[0-9]{4,}$'),
  (SELECT max(substring(material_code FROM 4)::bigint) FROM public.stock_received_bar_counters))
WHERE singleton;
INSERT INTO public.stock_received_bar_counters AS c(lot_id,last_number)
SELECT b.lot_id,max(split_part(bar.receipt_bar_code,'-',3)::bigint)
FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
WHERE bar.receipt_bar_code IS NOT NULL GROUP BY b.lot_id
ON CONFLICT(lot_id) DO UPDATE SET last_number=excluded.last_number WHERE c.last_number<excluded.last_number;
UPDATE public.stock_received_bar_counters c SET material_code=l.lot_code
FROM public.lots l WHERE l.id=c.lot_id AND l.lot_code ~ '^MP-[0-9]{4,}$' AND c.material_code IS NULL;

CREATE OR REPLACE FUNCTION public.reserve_material_bar_range(p_lot uuid,p_count integer)
RETURNS TABLE(prefix text,last_number bigint) LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE numbered text; current_code text;
BEGIN
  IF p_count IS NULL OR p_count<1 OR p_count>1000000 THEN RAISE EXCEPTION 'Invalid bar count' USING ERRCODE='22023'; END IF;
  SELECT lot_code INTO STRICT numbered FROM public.lots WHERE id=p_lot FOR UPDATE;
  SELECT c.material_code INTO current_code FROM public.stock_received_bar_counters c WHERE c.lot_id=p_lot FOR UPDATE;
  IF numbered ~ '^MP-[0-9]{4,}$' THEN
    IF current_code IS NOT NULL AND current_code<>numbered THEN RAISE EXCEPTION 'Conflicting material prefix'; END IF;
    current_code:=numbered;
  ELSIF current_code IS NULL THEN
    UPDATE public.stock_lot_code_counters SET last_material_number=last_material_number+1
      WHERE singleton RETURNING 'MP-'||last_material_number INTO STRICT current_code;
    IF EXISTS (SELECT FROM public.lots WHERE lot_code=current_code)
      THEN RAISE EXCEPTION 'Material prefix already used'; END IF;
  END IF;
  RETURN QUERY INSERT INTO public.stock_received_bar_counters AS c(lot_id,last_number,material_code)
    VALUES(p_lot,p_count,current_code)
    ON CONFLICT(lot_id) DO UPDATE SET last_number=c.last_number+excluded.last_number,material_code=excluded.material_code
    RETURNING c.material_code,c.last_number;
END $$;
REVOKE ALL ON FUNCTION public.reserve_material_bar_range(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reserve_material_bar_range(uuid,integer) TO cerp_app;

-- The existing immutable-code guard stays enabled. Only an absent identifier may be assigned.
CREATE OR REPLACE FUNCTION public.register_missing_material_bar_number() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE parent_lot uuid;
BEGIN
  IF TG_OP='UPDATE' AND OLD.receipt_bar_code IS NOT NULL THEN
    RAISE EXCEPTION 'Physical bar receipt code is immutable' USING ERRCODE='23514';
  END IF;
  SELECT lot_id INTO STRICT parent_lot FROM public.stock_batches WHERE id=NEW.stock_batch_id;
  SELECT r.prefix||'-'||r.last_number INTO STRICT NEW.receipt_bar_code
    FROM public.reserve_material_bar_range(parent_lot,1) r;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stock_material_bar_register_mp ON public.stock_material_bars;
CREATE TRIGGER stock_material_bar_register_mp BEFORE INSERT OR UPDATE OF receipt_bar_code ON public.stock_material_bars
FOR EACH ROW WHEN (NEW.receipt_bar_code IS NULL) EXECUTE FUNCTION public.register_missing_material_bar_number();

DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT bar.id FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
    WHERE bar.receipt_bar_code IS NULL ORDER BY b.lot_id,bar.public_number
  LOOP
    UPDATE public.stock_material_bars SET receipt_bar_code=NULL WHERE id=item.id AND receipt_bar_code IS NULL;
  END LOOP;
  IF EXISTS(SELECT FROM public.stock_material_bars WHERE receipt_bar_code IS NULL)
    THEN RAISE EXCEPTION 'Unnumbered physical bars remain'; END IF;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
COMMIT;
