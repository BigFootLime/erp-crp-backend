import { proposeMaterialCoverage, type MaterialLot, type MaterialNeed } from "./of-material";

/** Test each permitted article against the same remaining stock. Only the final proposal may consume it. */
export function preferredMaterial<T extends MaterialNeed>(
  choices: T[], lots: MaterialLot[], policy: NonNullable<Parameters<typeof proposeMaterialCoverage>[2]>,
  barAvailability: Map<string, number>,
): T {
  if (choices.length < 2) return choices[0];
  return choices.find(need => {
    const [trial] = proposeMaterialCoverage([need], lots, {
      ...policy, usedOrigins: new Set(policy.usedOrigins),
    }, new Map(barAvailability));
    return trial.purchaseMissing === 0 && trial.selections.length > 0;
  }) ?? choices[0];
}
