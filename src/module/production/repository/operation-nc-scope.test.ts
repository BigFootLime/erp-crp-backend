import { describe, expect, it } from "vitest";
import { allowedAfterSorting } from "./operation-nc-scope";

const edges = [
  { predecessor:"tr", successor:"machining" }, { predecessor:"machining", successor:"control" },
  { predecessor:"control", successor:"packing" }, { predecessor:"tr", successor:"other" }
];
const scope = { nc_id:"n1", operation_id:"tr", origin_id:"source" };
const batch = { operation_id:"tr", successor_operation_id:"machining", subcontract_origin_id:"source", effective:2 };

describe("Non-conformité sur un retour trié", () => {
  it("n'autorise que la branche effectivement alimentée en pièces bonnes", () => {
    expect([...allowedAfterSorting(["n1"], [scope], [batch], edges)]).toEqual(["machining","control","packing"]);
  });
  it("maintient les autres NC et refuse les preuves absentes ou ambiguës", () => {
    expect(allowedAfterSorting(["n1","n2"], [scope], [batch], edges).size).toBe(0);
    expect(allowedAfterSorting(["n1"], [scope,scope], [batch], edges).size).toBe(0);
    expect(allowedAfterSorting(["n1"], [], [batch], edges).size).toBe(0);
  });
  it("ne libère rien sur une réservation, un transfert annulé ou provenant d'une autre origine", () => {
    for (const change of [{effective:0},{subcontract_origin_id:"x"},{operation_id:"y"},{successor_operation_id:"control"}]) {
      expect(allowedAfterSorting(["n1"], [scope], [{...batch,...change}], edges).size).toBe(0);
    }
    expect(allowedAfterSorting(["n1"], [scope], [], edges).size).toBe(0);
  });
  it("admet les bonnes pièces libérées sur un autre retour du même dossier, même si ce retour-ci est intégralement isolé", () => {
    const segregated = { ...scope, other_origin_ids: ["lot-avant", "lot-apres"] };
    const previous = { ...batch, subcontract_origin_id: "lot-avant", effective: 4 };
    const next = { ...batch, subcontract_origin_id: "lot-apres", effective: 4 };
    for (const transfers of [[previous], [next], [previous, next]]) {
      expect([...allowedAfterSorting(["n1"], [segregated], transfers, edges)]).toEqual(["machining","control","packing"]);
    }
    for (const delta of [{effective:0},{operation_id:"autre"},{subcontract_origin_id:"non-lie"}]) {
      expect(allowedAfterSorting(["n1"], [segregated], [{...next,...delta}], edges).size).toBe(0);
    }
    expect(allowedAfterSorting(["n1","autre-nc"], [segregated], [next], edges).size).toBe(0);
  });
  it("conserve l'intersection des phases atteintes quand deux écarts coexistent", () => {
    const second = {nc_id:"n2",operation_id:"machining",origin_id:"o2"};
    const transfer = {operation_id:"machining",successor_operation_id:"control",subcontract_origin_id:"o2",effective:1};
    expect([...allowedAfterSorting(["n1","n2"], [scope,second], [batch,transfer], edges)]).toEqual(["control","packing"]);
  });
});
