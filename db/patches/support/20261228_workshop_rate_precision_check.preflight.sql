SELECT pg_relation_size('public.of_operations') AS bytes_to_scan,
       count(*) FILTER (WHERE hourly_rate_applied NOT BETWEEN 0 AND 9999999999.99) AS invalid_rates
FROM public.of_operations;
