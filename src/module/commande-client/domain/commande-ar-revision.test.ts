import { describe, expect, it } from "vitest";
import { arPromiseSchedule, onlyArPromiseDatesChanged } from "./commande-ar-revision";

describe("AR de révision des échéances", () => {
  const base = {
    general_terms: {version_id:"V1",sha256:"terms"},
    header: {numero:"CMD-123",statut:"AR_PRET",total_ht:10},
    lines: [{designation:"Pièce",quantite:5,prix_unitaire_ht:2,delai_client:"2026-12-01",delai_interne:"2026-11-29"}],
  };
  const revised = {
    ...base, header:{...base.header,statut:"EN_PRODUCTION"},
    lines:[{...base.lines[0],delai_interne:"2026-12-02",promise_schedule:[{quantity:"5.000",due_date:"2026-12-08"}]}],
  };
  it("preserves the commercial terms while dates and workshop progress can evolve", () => {
    expect(onlyArPromiseDatesChanged(base,revised)).toBe(true);
    expect(onlyArPromiseDatesChanged(base,{...revised,lines:[{...revised.lines[0],quantite:6}]})).toBe(false);
    expect(onlyArPromiseDatesChanged(base,{...revised,lines:[{...revised.lines[0],prix_unitaire_ht:0}]})).toBe(false);
    expect(onlyArPromiseDatesChanged(base,{...revised,general_terms:null})).toBe(false);
  });
  it("recognizes identical commitments in historical and split-capable versions", () => {
    expect(arPromiseSchedule(base.lines)).toEqual(arPromiseSchedule([
      {...base.lines[0],promise_schedule:[{quantity:"005.000",due_date:"2026-12-01"}]},
    ]));
    expect(arPromiseSchedule(base.lines)).not.toEqual(arPromiseSchedule(revised.lines));
  });
});
