import { describe, expect, it } from "vitest";
import { preferredMaterial } from "./material-alternatives";
import type { MaterialLot, MaterialNeed } from "./of-material";
import { addAchatSchema, updateAchatSchema } from "../../pieces-techniques/validators/pieces-techniques.validators";

const choices: MaterialNeed[] = ["LAMINE","FT","ETIRE"].map(articleId=>({
  key:"purchase", articleId, unit:"u", required:10, reserved:0, consumed:0, expected:0, receivedBlocked:0,
  requirements:{ grade:null, condition:null, ownerClientId:null, dimensions:{}, certificates:[], manualChecks:[] },
}));
function lot(id:string, available=10): MaterialLot {
  return { id, articleId:id, batchId:id, code:id, unit:"u", quality:"LIBERE", available,
    receivedAt:"2026-12-07", grade:null, condition:null, ownerClientId:null, dimensions:{}, certificates:[], manualVerified:false };
}
const policy={maximumLots:1,usedOrigins:new Set<string>(),originsByLot:{}};
const pick=(...lots:MaterialLot[])=>preferredMaterial(choices,lots,policy,new Map()).articleId;

describe("Priorité des matières d'une même ligne",()=>{
  it("utilise la première référence couvrant la totalité du besoin, sans mélanger",()=>{
    expect(pick(lot("FT"),lot("LAMINE"))).toBe("LAMINE");
    expect(pick(lot("ETIRE"),lot("FT"),lot("LAMINE",9))).toBe("FT");
    expect(pick(lot("ETIRE",8),lot("FT",2))).toBe("LAMINE");
    expect(policy.usedOrigins.size).toBe(0);
  });
  it("exclut la quarantaine, le stock réservé et la matière d'un autre client",()=>{
    expect(pick({...lot("LAMINE"),quality:"QUARANTAINE"},{...lot("FT"),ownerClientId:"other"},lot("ETIRE"))).toBe("ETIRE");
    expect(pick({...lot("LAMINE"),stockLevelId:"s",levelAvailable:0},lot("FT"))).toBe("FT");
    expect(pick({...lot("LAMINE"),qualityAvailable:9},lot("FT"))).toBe("FT");
  });
  it("conserve une sélection figée même si la matière prioritaire redevient disponible",()=>{
    expect(preferredMaterial([choices[1]],[lot("LAMINE")],policy,new Map()).articleId).toBe("FT");
  });
  it("refuse les doublons et les remplacements hors matière, autorise la suppression explicite",()=>{
    const a="10000000-0000-4000-8000-000000000001", b="10000000-0000-4000-8000-000000000002";
    const valid={type_achat:"MATIERE", article_id:a,alternative_article_ids:[b]};
    expect(addAchatSchema.parse({body:valid}).body.alternative_article_ids).toEqual([b]);
    for(const body of [{...valid,type_achat:"TRAITEMENT"},{...valid,alternative_article_ids:[b,b]},{...valid,alternative_article_ids:[a]}])
      expect(addAchatSchema.safeParse({body}).success).toBe(false);
    expect(updateAchatSchema.parse({body:{alternative_article_ids:[]}}).body.alternative_article_ids).toEqual([]);
  });
});
