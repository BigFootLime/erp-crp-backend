// Same inclusion rules as fn_production_operation_real_hours. Use endpoints
// for the display only. Do not change the stored minutes or costing basis.
export const OBSERVED_OPERATOR_SECONDS_SQL = `(
  SELECT SUM(segment.seconds)::float8
  FROM (
    SELECT EXTRACT(EPOCH FROM (t.end_ts - t.start_ts)) AS seconds
    FROM public.production_pointages t
    LEFT JOIN public.production_activity_categories c ON c.code=t.activity_code
    WHERE t.operation_id=op.id AND t.status='DONE' AND t.duration_minutes IS NOT NULL
      AND t.end_ts>=t.start_ts AND COALESCE(c.counts_operator_time,true)
    UNION ALL
    SELECT EXTRACT(EPOCH FROM (l.ended_at - l.started_at))
    FROM public.of_time_logs l
    WHERE l.of_operation_id=op.id AND l.pointage_id IS NULL
      AND l.ended_at>=l.started_at AND l.duration_minutes IS NOT NULL
  ) segment
)`;
