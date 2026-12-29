SELECT current_database(), relname, reltuples::bigint AS estimated_rows,
       pg_total_relation_size(oid) AS bytes, pg_get_userbyid(relowner) AS table_owner
FROM pg_catalog.pg_class WHERE oid IN ('public.articles'::regclass, 'public.article_subcontract_definition'::regclass, 'public.pieces_techniques_achats'::regclass);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.articles'::regclass,'article_reference_purchase_price_ok','purchase_price_reference','numeric'::regtype),
      ('public.article_subcontract_definition'::regclass,'subcontract_lead_time_ok','lead_time_days','integer'::regtype),
      ('public.article_subcontract_definition'::regclass,'subcontract_lead_time_ok','lead_time_basis','text'::regtype),
      ('public.pieces_techniques_achats'::regclass,'purchase_blank_yield_ok','planned_blank_count','integer'::regtype),
      ('public.pieces_techniques_achats'::regclass,'purchase_blank_yield_ok','usable_blank_count','integer'::regtype)
    ) AS requested(rel,ck,col,kind)
    JOIN pg_catalog.pg_attribute a ON a.attrelid=requested.rel AND a.attname=requested.col AND NOT a.attisdropped
    WHERE a.atttypid<>requested.kind OR a.atttypmod<>-1 OR a.attnotnull
  ) THEN RAISE EXCEPTION 'Conflicting technical preparation columns'; END IF;
END $$;
SELECT (SELECT count(*) FROM public.articles) AS articles,
       (SELECT count(*) FROM public.article_subcontract_definition) AS definitions,
       (SELECT count(*) FROM public.pieces_techniques_achats) AS purchases,
       (SELECT sum(coefficient_chute) FROM public.pieces_techniques_achats) AS total_loss_factor,
       (SELECT sum(sale_price_reference) FROM public.articles) AS total_sale_price;
