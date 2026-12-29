import { describe, expect, it } from "vitest";
import { evaluateMachiningGrouping, type MachiningGroupOperation } from "./machining-group";

function operation(of_id: number, phase: number, type: string | null, overrides: Partial<MachiningGroupOperation> = {}) {
  return {
    id: String(of_id) + "-" + phase, of_id, phase, label: phase === 20 ? "Tournage" : "Passivation",
    active: true, started: false, finished: false, available: true, type, setup: 0, unit: 0, base: 1, coefficient: 1,
    definition: { machine_family_code: "T", numero_programme: "P20", machine_ids: ["T01", "T02"] }, ...overrides,
  };
}

describe("règle de regroupement d’usinage", () => {
  it.each([
    { programmes_complementaires:["P20-FIN"] },
    { programme_ponctuel:"P20-BIS" },
  ])("exclut la phase si un programme diffère (%j)", change => {
    const base=operation(1,20,"TOURNAGE");
    const updated=operation(2,20,"TOURNAGE",{definition:{...base.definition,...change}});
    expect(() => evaluateMachiningGrouping([base], [updated], false,false,false))
      .toThrow(expect.objectContaining({code:"MACHINING_GROUP_NO_COMMON_OPERATION"}));
  });

  it.each([[false, false], [true, false], [false, true]])("autorise avec usinage=%s et départ=%s", (started, dispatched) => {
    const base = operation(1, 20, "TOURNAGE", { started, finished: started });
    const additional = [
      operation(2, 20, "TOURNAGE", { definition: { ...base.definition, machine_ids: ["T02", "T01"] } }),
      operation(2, 50, "SOUS_TRAITANCE"),
    ];
    expect(evaluateMachiningGrouping([base], additional, dispatched, false, false).operations).toEqual([
      { base_operation_id: base.id, additional_operation_id: additional[0].id, base_operation_finished: started, phase: 20, label: "Tournage" },
    ]);
  });

  it("refuse si l’usinage et le départ sont attestés", () => {
    expect(() => evaluateMachiningGrouping([operation(1, 20, "TOURNAGE", { started: true })], [], true, false, false))
      .toThrow(expect.objectContaining({ code: "MACHINING_GROUP_BASE_TOO_LATE" }));
  });

  it("préserve une phase externe historique sans départ attestable", () => {
    const external = operation(1, 50, "SOUS_TRAITANCE", { started: true });
    const additional = [operation(2, 20, "TOURNAGE")];
    const allow = evaluateMachiningGrouping([operation(1, 20, "TOURNAGE"), external], additional, false, false, false);
    expect(allow.baseDispatchUncertain).toBe(true);
    expect(() => evaluateMachiningGrouping([operation(1, 20, "TOURNAGE", { started: true }), external], additional, false, false, false))
      .toThrow(expect.objectContaining({ code: "MACHINING_GROUP_HISTORY_UNCERTAIN" }));
  });

  it("refuse programme différent et OF complémentaire déjà exécuté", () => {
    const base = [operation(1, 20, "TOURNAGE")];
    expect(() => evaluateMachiningGrouping(base, [operation(2, 20, "TOURNAGE", { definition: { numero_programme: "AUTRE" } })], false, false, false))
      .toThrow(expect.objectContaining({ code: "MACHINING_GROUP_NO_COMMON_OPERATION" }));
    expect(() => evaluateMachiningGrouping(base, [operation(2, 20, "TOURNAGE", { started: true })], false, false, false))
      .toThrow(expect.objectContaining({ code: "MACHINING_GROUP_ADDITIONAL_STARTED" }));
  });
});
