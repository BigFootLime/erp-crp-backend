function micrometres(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const units = Math.round(value * 1000);
  return Number.isSafeInteger(units) && units / 1000 === value ? units : null;
}

// A CUT event records one physical loss of length, possibly split across reservations.
// extraMm and extraCutMm describe reservation extensions already included in that loss.
export function barCutEvidence(quantityMm: number | null, sources: unknown) {
  const total = micrometres(quantityMm);
  if (!total || !Array.isArray(sources) || !sources.length) return null;
  let cut = 0;
  let discarded = 0;
  for (const source of sources) {
    const length = micrometres(source?.cutMm);
    const waste = micrometres(source?.discardedMm);
    if (!length || waste === null) return null;
    cut += length;
    discarded += waste;
  }
  if (cut + discarded !== total) return null;
  return { cut_mm: cut / 1000, discarded_mm: discarded / 1000 };
}
