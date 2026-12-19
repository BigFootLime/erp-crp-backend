\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';
DO $verify$
BEGIN
  IF NOT coalesce((SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.protect_material_bar_identity_1246()'::regprocedure) IN ('8443eec2df323b02e0595ad7a4bbb547', '61eacee1d223a39835312aa2303ec334'),false)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stock_material_bars'::regclass
       AND tgfoid='public.protect_material_bar_identity_1246()'::regprocedure AND tgenabled IN ('O','A'))
     OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.stock_movements'::regclass
       AND attname='doc_id' AND atttypid IN ('text'::regtype,'uuid'::regtype,'varchar'::regtype) AND NOT attisdropped) THEN
    RAISE EXCEPTION 'Unexpected physical bar guard or stock movement identifier' USING ERRCODE='55000';
  END IF;
END $verify$;

-- Compare transfer references without parsing unrelated document identifiers as UUIDs.
DO $guard$
BEGIN
  IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.protect_material_bar_identity_1246()'::regprocedure) <> '8443eec2df323b02e0595ad7a4bbb547' THEN
    EXECUTE replace(pg_get_functiondef('public.protect_material_bar_identity_1246()'::regprocedure),'leg.doc_id::text=m.id::text','leg.doc_id=m.id');
  END IF;
END $guard$;
DO $verify$
BEGIN
  IF NOT coalesce((SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.protect_material_bar_identity_1246()'::regprocedure) IN ('8443eec2df323b02e0595ad7a4bbb547'),false)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stock_material_bars'::regclass
       AND tgfoid='public.protect_material_bar_identity_1246()'::regprocedure AND tgenabled IN ('O','A'))
     OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.stock_movements'::regclass
       AND attname='doc_id' AND atttypid IN ('text'::regtype,'uuid'::regtype,'varchar'::regtype) AND NOT attisdropped) THEN
    RAISE EXCEPTION 'Unexpected physical bar guard or stock movement identifier' USING ERRCODE='55000';
  END IF;
END $verify$;
COMMIT;
