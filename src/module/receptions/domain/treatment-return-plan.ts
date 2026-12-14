import { HttpError } from "../../../utils/httpError";
import { requiredSampleCount, resolveCharacteristicBounds, type QualityCharacteristicSpec } from "../../qualite/domain/quality-plan";
import type { readSubcontractReturnSources } from "../../subcontract/subcontract-return-proof.repository";

export type ReturnPlanSource = Pick<Awaited<ReturnType<typeof readSubcontractReturnSources>>[number], "issueId" | "quantity" | "proofs" | "recorded">;
type Plan = { code: string; characteristics: QualityCharacteristicSpec[] };
type Measurement = { characteristicKey: string; sampleNo: number; value: number };

function isDirectPlanDimension(spec: QualityCharacteristicSpec) {
  return !spec.requires_instrument && !spec.method && !spec.acceptance_rule && spec.characteristic_type === "DIMENSIONAL"
    && spec.value_kind === "NUMERIC" && spec.unit?.trim().toLowerCase() === "mm";
}

export function validateStandalonePlanMeasurements(plans: Plan[], source: ReturnPlanSource, measurements: Measurement[]) {
  const seen = new Set<string>();
  const original = new Set(source.proofs.flatMap(proof => proof.measurements).map(point => `${point.characteristicKey}:${point.sampleNo}`));
  return measurements.map(point => {
    const key = `${point.characteristicKey}:${point.sampleNo}`;
    const plan = plans.find(plan => plan.characteristics.some(spec => spec.key === point.characteristicKey && spec.mandatory
      && isDirectPlanDimension(spec) && point.sampleNo >= 1 && point.sampleNo <= requiredSampleCount(spec, source.quantity)));
    if (!plan || seen.has(key) || original.has(key))
      throw new HttpError(422,"SUBCONTRACT_RETURN_PLAN_MEASUREMENT_INVALID",
        "Utilisez chaque cote prévue par le plan une seule fois. Saisissez les points issus du relevé de départ dans leurs champs d’origine.");
    seen.add(key);
    const spec = plan.characteristics.find(spec=>spec.key===point.characteristicKey)!;
    return {...point, planCode:plan.code, label:spec.label, unit:"mm", ...resolveCharacteristicBounds(spec)};
  });
}

export function assertTreatmentReturnPlanEvidence(plan: Plan, sources: ReturnPlanSource[]) {
  const missing: Array<{ issueId: string; characteristicKey: string; label: string; unit: string | null;
    requiredSamples: number; capturedSamples: number; instrumentCategory: string | null; writableInReturn: boolean;
    standaloneSampleNumbers: number[]; min: number | null; max: number | null }> = [];
  for (const spec of plan.characteristics.filter(point => point.mandatory)) {
    for (const source of sources) {
      const count = requiredSampleCount(spec, source.quantity);
      const directlyComparable = !spec.requires_instrument && !spec.method && !spec.acceptance_rule;
      const aspect = directlyComparable && spec.characteristic_type === "VISUAL" && spec.expected_boolean === true
        && spec.value_kind === "BOOLEAN" && /^(aspect|retour-traitement-aspect)$/i.test(spec.key) && count === 1;
      if (aspect && (source.recorded?.appearance === "OK" || source.recorded?.goodAppearanceConfirmed === true)) continue;
      const dimension = isDirectPlanDimension(spec);
      const originalNumbers = new Set(source.proofs.flatMap(proof => proof.measurements)
        .filter(point => point.characteristicKey === spec.key).map(point => point.sampleNo));
      const entered = source.recorded?.measurements?.filter(point => point.characteristicKey === spec.key
        && point.sampleNo >= 1 && point.sampleNo <= count) ?? [];
      const standalone = source.recorded?.planMeasurements?.filter(point => point.characteristicKey === spec.key
        && point.sampleNo >= 1 && point.sampleNo <= count && !originalNumbers.has(point.sampleNo)) ?? [];
      const samples = dimension ? new Map([...entered.map(point => [point.sampleNo, point.valueMm] as const),
        ...standalone.map(point => [point.sampleNo, point.value] as const)]) : new Map<number, number>();
      const bounds = resolveCharacteristicBounds(spec);
      const coveredCount = [...originalNumbers].filter(number=>number >= 1 && number <= count).length;
      const writableDimension = dimension && coveredCount <= 100 && count - coveredCount <= 100;
      if ([...samples.values()].some(value => (bounds.min !== null && value < bounds.min - 1e-9) ||
        (bounds.max !== null && value > bounds.max + 1e-9))) {
        throw new HttpError(409, "SUBCONTRACT_RETURN_PLAN_OUT_OF_TOLERANCE",
          `La mesure « ${spec.label} » est hors tolérance du plan ${plan.code}. Déclarez une non-conformité dans Réceptions.`,
          { planCode: plan.code, characteristicKey: spec.key, label: spec.label, unit: spec.unit, ...bounds });
      }
      if (samples.size < count) missing.push({ issueId: source.issueId, characteristicKey: spec.key, label: spec.label,
        unit: spec.unit, requiredSamples: count, capturedSamples: samples.size, instrumentCategory: spec.instrument_category,
        writableInReturn: aspect || Boolean(writableDimension), standaloneSampleNumbers: writableDimension
          ? Array.from({length:count},(_,index)=>index+1).filter(number=>!originalNumbers.has(number)&&!samples.has(number))
          : [], ...bounds });
    }
  }
  if (missing.length) {
    const labels = [...new Set(missing.map(point => point.label))].join(", ");
    const action = missing.every(point => point.writableInReturn)
      ? "Renseignez ces mesures dans le contrôle du retour, puis validez à nouveau."
      : "Complétez la fiche de retour avec les preuves exigées par le plan avant de valider le lot depuis Réceptions.";
    throw new HttpError(409, "SUBCONTRACT_RETURN_PLAN_EVIDENCE_REQUIRED", `Le plan ${plan.code} exige : ${labels}. ${action}`,
      { planCode: plan.code, missing, action });
  }
}
