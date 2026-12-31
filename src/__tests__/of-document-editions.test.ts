import { describe, expect, it } from "vitest";
import { pdfPageTexts } from "./helpers/pdf-text";
import { OF_WORKSHOP_TEMPLATE_VERSION, buildOfDocumentPayload } from "../module/production/domain/of-document";
import { renderOfDocument } from "../module/production/services/of-document-render";
import { buildFixtureInput } from "../../test-support/production/of-document.fixture";

describe("Reprint editions issued before the shorter labels", () => {
  // Captured on the same input before changing labels. The reprint path verifies
  // this exact digest when it has to rebuild a PDF from an archived payload.
  it.each([
    ["of-ordre-fabrication/1.3", "bdff94d8e14f3093df86b7a40f8e71915900dae8b059f21d980fc5f3ca803c68"],
    ["of-ordre-fabrication/1.4", "c7df1ba82bd5dbefd2244280895d91a5b826ff2102184b318d63a9bf8676f8a6"],
    ["of-ordre-fabrication/1.5", "82940ca701317f2ffb5809ca1dde34901d8c43f34fd90888448cd23afa029fef"],
    ["of-ordre-fabrication/1.6", "cf0e5a8ad3e9199d09d4799e6f28f37c1a0a308fd9733ceb748b9ec22a95f0e3"],
    ["of-ordre-fabrication/1.7", "1a216613415712dd5763a97ed02aa3d6d87f5f5cffbaba8c938ef2647cff99aa"],
    ["of-ordre-fabrication/1.8", "bc0da4b617405ee5020c1466797e811ef5a6b8be3b832dc93138b39590030b3b"],
    ["of-ordre-fabrication/1.9", "fd0eaea8351e00e00c4231463b6bb96e192ebf751d06f6cc039e6272d35a6457"],
  ] as const)("replays %s byte for byte", async (templateVersion, expected) => {
    const payload = buildOfDocumentPayload(buildFixtureInput({
      templateVersion,
      clientPlanningColor: "#FCE7F3",
    }));
    const result = await renderOfDocument(payload);
    expect(result.sha256).toBe(expected);
    expect(result.buffer.subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("Libellés de la fiche d’atelier courante", () => {
  it("distingue la ponctuation du gabarit d’une référence saisie par le client", async () => {
    const input = buildFixtureInput({
      templateVersion: OF_WORKSHOP_TEMPLATE_VERSION,
      pieceDesignation: "BRIDE — A-91",
      derniereFabrication: { numero: "912", date: null },
      affaires: [{ affaireId: 23149, numero: "23 149", delaiClient: null, quantite: null }],
    });
    input.decoupe = { ...input.decoupe, piecesParBrut: null, nombreBruts: null };
    const payload = buildOfDocumentPayload(input);
    const printed = pdfPageTexts((await renderOfDocument(payload)).buffer).join("\n");
    expect(printed).toContain("BRIDE — A-91");
    expect(printed.replaceAll("BRIDE — A-91", "")).not.toMatch(/[\u2013-\u2015\u0096\u0097]/);
    expect(printed).toContain("À définir");
    expect(printed).toContain("912");
  });
});
