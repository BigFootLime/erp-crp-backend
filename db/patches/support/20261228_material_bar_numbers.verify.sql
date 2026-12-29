DO $$
BEGIN
  IF EXISTS(SELECT FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
      JOIN public.lots l ON l.id=b.lot_id LEFT JOIN public.stock_received_bar_counters c ON c.lot_id=l.id
      WHERE bar.receipt_bar_code IS NULL OR c.lot_id IS NULL
      OR bar.receipt_bar_code !~ '^MP-[0-9]{4,}-[1-9][0-9]*$'
      OR split_part(bar.receipt_bar_code,'-',3)::bigint>c.last_number
      OR split_part(bar.receipt_bar_code,'-',2) IS DISTINCT FROM substring(coalesce(c.material_code,l.lot_code) FROM 4)
      OR (l.lot_code ~ '^MP-[0-9]{4,}$' AND split_part(bar.receipt_bar_code,'-',2)<>substring(l.lot_code FROM 4)))
    THEN RAISE EXCEPTION 'Invalid physical bar numbering'; END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='public.stock_material_bars'::regclass
    AND tgname IN ('stock_material_bar_receipt_code_immutable','stock_material_bar_register_mp') AND tgenabled='O')<>2
    OR NOT has_function_privilege('cerp_app','public.reserve_material_bar_range(uuid,integer)','EXECUTE')
    OR NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid='public.stock_material_bars_receipt_code_uq'::regclass AND indisvalid AND indisunique)
    THEN RAISE EXCEPTION 'Missing material numbering guard'; END IF;
END $$;
SELECT count(*) AS barres, count(DISTINCT receipt_bar_code) AS codes, sum(remaining_length_mm) AS solde_mm
FROM public.stock_material_bars;
