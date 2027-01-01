import type { MetrologyUsageRequirement } from "../../metrologie/domain/metrology-eligibility";
import { resolveCharacteristicBounds, type QualityCharacteristicSpec } from "./quality-plan";

// Only used when listing or recording an actual instrument. An optional
// instrument may be omitted, but it must still be usable if it is recorded.
export function measurementInstrumentRequirement(spec: QualityCharacteristicSpec): MetrologyUsageRequirement {
  const bounds = resolveCharacteristicBounds(spec);
  return {
    characteristic_key: spec.key,
    requires_instrument: true,
    instrument_category: spec.instrument_category,
    method: spec.method,
    unit: spec.unit,
    nominal: spec.nominal,
    tolerance_min: bounds.min,
    tolerance_max: bounds.max,
    requires_certificate: spec.criticality === "CRITICAL",
  };
}
