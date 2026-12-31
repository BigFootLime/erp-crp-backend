import { describe, expect, it } from "vitest";

import {
  buildGeneratedDesignation,
  formatThicknessSentence,
  thicknessToMicrometers,
  type DesignationContext,
} from "../module/surface-finish/domain/surface-finish-policy";

const base: DesignationContext = {
  code_piece: "PL-120-A", indice: "A", nom_diminutif: "OA",
  finition_courte: "Anodisation noire", teinte_ral: null, couleur: "NOIR",
  epaisseur_nominale_um: null, epaisseur_min_um: null, classe: null, perimetre: "PIECE_ENTIERE", zones: [],
};

describe("Consignes de finition et sens des limites", () => {
  it.each([
    [null, null, null, null],
    [null, null, 12.375, "12,375 µm max."],
    [12.3421, null, null, "12,3421 µm min."],
    [null, 12.375, null, "12,375 µm"],
    [0, null, 0.0001, "0 à 0,0001 µm"],
    [10.185, 12.375, 13.25, "12,375 µm (10,185 à 13,25 µm)"],
    [null, 12.375, 13, "12,375 µm (13 µm max.)"],
    [10, 12.375, null, "12,375 µm (10 µm min.)"],
  ] as const)("génère la consigne pour le minimum %s, la cote %s et le maximum %s", (min, nom, max, expected) => {
    expect(formatThicknessSentence({ epaisseur_min_um: min, epaisseur_nominale_um: nom, epaisseur_max_um: max })).toBe(expected);
  });

  it("affiche aussi la limite maximale sur l'article quand elle est seule", () => {
    const max = thicknessToMicrometers(0.012375, "mm");
    expect(buildGeneratedDesignation({ ...base, epaisseur_max_um: max })).toContain("12,375 µm max.");
  });

  it("conserve la précision et ne répète pas les mêmes qualificatifs", () => {
    const params = { ...base, epaisseur_nominale_um: 12.375, couleur: "NOIRE" };
    expect(buildGeneratedDesignation(params)).toBe("PS/OA-PL-120-A · Anodisation noire 12,375 µm");
    expect(buildGeneratedDesignation({ ...params, finition_courte: "Anodisation noire 12,375 µm" }))
      .toBe("PS/OA-PL-120-A · Anodisation noire 12,375 µm");
    expect(buildGeneratedDesignation({ ...params, finition_courte: "Anodisation noire 112,375 µm" }))
      .toContain("112,375 µm 12,375 µm");
  });
});
