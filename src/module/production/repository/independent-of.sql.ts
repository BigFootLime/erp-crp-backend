/** Alias o is the candidate OF. A BOM child is independent unless an active allocation covers it. */
export const INDEPENDENT_OF_SQL = `NOT EXISTS (
  SELECT 1 FROM public.production_consolidation_allocations coverage
  WHERE coverage.source_of_id = o.id AND coverage.state = 'ACTIVE'
)`;
