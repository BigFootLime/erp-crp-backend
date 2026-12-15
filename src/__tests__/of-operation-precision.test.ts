import { expect, test } from "vitest";
import { buildOfDocumentPayload, OF_WORKSHOP_TEMPLATE_VERSION } from "../module/production/domain/of-document";
import { buildFixtureInput } from "../../test-support/production/of-document.fixture";

test("la gamme d’atelier conserve les 13,5 minutes de réglage et les 2,25 minutes par pièce", () => {
  const input = buildFixtureInput({ templateVersion: OF_WORKSHOP_TEMPLATE_VERSION });
  const op = { ...input.operations[0]!, preparation: 0.225, tempsUnitaire: 0.0375, coefficient: 1 };
  const doc = buildOfDocumentPayload({ ...input, quantiteLancee: 26, operations: [op] });
  expect(doc.phases[0]).toMatchObject({ preparationLabel: "13,5 min", tempsUnitaireLabel: "2,25 min / pièce" });
  expect(buildOfDocumentPayload({ ...input, templateVersion: "of-ordre-fabrication/1.8", operations: [op] }).phases[0]!.preparationLabel).toBe("14 min");
});
