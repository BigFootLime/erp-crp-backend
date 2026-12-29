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
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=requested.rel AND a.attname=requested.col AND NOT a.attisdropped
    LEFT JOIN pg_catalog.pg_constraint c ON c.conrelid=requested.rel AND c.conname=requested.ck AND c.convalidated
    WHERE a.atttypid IS DISTINCT FROM requested.kind OR a.atttypmod<>-1 OR a.attnotnull OR c.oid IS NULL
  ) THEN RAISE EXCEPTION 'Invalid technical preparation columns or constraints'; END IF;
END $$;
SELECT (SELECT count(*) FROM public.articles) AS articles,
       (SELECT count(*) FROM public.article_subcontract_definition) AS definitions,
       (SELECT count(*) FROM public.pieces_techniques_achats) AS purchases,
       (SELECT sum(coefficient_chute) FROM public.pieces_techniques_achats) AS total_loss_factor,
       (SELECT sum(sale_price_reference) FROM public.articles) AS total_sale_price;
