import { describe, expect, it } from "vitest";
import { machineProductionShifts, machineWorkingMinutes } from "./resource-working-hours";
import { estimateDuration } from "./central-estimation";
import { outstanding, proposeCoverage, sourceAvailable } from "./central-coverage";
import { addWorkingDays, expandCalendar } from "./central-calendar";
import { capacitySlot, operationCapacityMinutes, schedule } from "./central-scheduler";
import type { CentralTask, CoverageSource, Demand, Resource } from "../types/planning-central.types";
const from = "2026-09-07T06:00:00.000Z";
const resource: Resource = { id: "machine:1", kind: "MACHINE", label: "DMU", timezone: "Europe/Paris",
  version: "1", availability: [{ start: from, end: "2026-09-07T10:00:00.000Z" }, { start: "2026-09-08T06:00:00.000Z", end: "2026-09-08T16:00:00.000Z" }] };
function task(id: string, patch: Partial<CentralTask> = {}): CentralTask {
  return { id, source: "OPERATION", operationId: id, programmingId: null, ofId: 1, orderId: 1,
    ofNumber: "OF-1", reference: "PIECE", revision: "C", label: id, view: "machines", internal: false,
    internalPurpose: null, quantity: 100, good: 0, scrap: 0, rework: 0, released: 0, resourceIds: ["machine:1"],
    eligibleResourceIds: ["machine:1"], committed: null, forecast: null, actual: null, commitment: "FORECAST",
    locked: false, readiness: "READY", blockers: [], earliestStart: null, due: null, priority: 0, createdAt: from,
    version: "1", estimate: estimateDuration({ contextKey: id, routingSetupMinutes: 0, routingUnitMinutes: 1,
      quantity: 100, good: 0, scrap: 0, rework: 0, observations: [] }), ...patch };
}
const supply: CoverageSource = { id: "of:100", kind: "FORECAST", articleId: "piece", revision: "C", unit: "PCE",
  contractId: null, quantity: 100, usable: true, availableAt: from, version: "1" };
const demand: Demand = { id: "line:1", articleId: "piece", compatibleRevisions: ["C"], unit: "PCE", contractId: null, quantity: 60, due: from };
const allocations = [{ id: "a", sourceId: supply.id, demandId: demand.id, quantity: 60, transferredQuantity: 0, cancelled: false },
  { id: "b", sourceId: supply.id, demandId: "line:2", quantity: 25, transferredQuantity: 0, cancelled: false }];
describe("planning central — couverture économique", () => {
  it("100 à produire, 60 + 25 affectées, 15 libres sans créer de nouvelle charge", () => {
    expect(sourceAvailable(supply, allocations)).toBe(15);
    const result = proposeCoverage([demand, { ...demand, id: "line:2", quantity: 25 }], [supply], allocations);
    expect(result.map(r => r.missing)).toEqual([0, 0]);
    expect(result.flatMap(r => r.allocations)).toEqual([]);
    expect(supply.quantity).toBe(100);
  });
  it("40 réceptionnées: 40 physiques réservées, 60 encore attendues, toujours 15 libres", () => {
    const physical = { ...supply, id: "lot:1", kind: "PHYSICAL" as const, quantity: 40 };
    const next = [{ ...allocations[0], transferredQuantity: 40 }, allocations[1],
      { ...allocations[0], id: "stock-reservation:1", sourceId: physical.id, quantity: 40 }];
    expect(sourceAvailable({ ...supply, quantity: 60 }, next) + sourceAvailable(physical, next)).toBe(15);
    expect(proposeCoverage([demand], [{ ...supply, quantity: 60 }, physical], next)[0]).toMatchObject({ existing: 60, missing: 0, allocations: [] });
  });
  it("quarantaine, indice, unité et périmètre incompatible ne couvrent pas un besoin", () => {
    const sources = [
      { ...supply, id: "quarantine", usable: false },
      { ...supply, id: "revision", revision: "B" },
      { ...supply, id: "unit", unit: "KG" },
      { ...supply, id: "scope", contractId: "other" },
    ];
    expect(proposeCoverage([demand], sources, [])[0].missing).toBe(60);
  });
  it("considère les besoins non réservés et ne suraffecte pas entre commandes", () => {
    const result = proposeCoverage([demand, { ...demand, id: "line:2" }], [supply], []);
    expect(result.map(r => r.missing)).toEqual([0, 20]);
    expect(result.flatMap(r => r.allocations).reduce((s, a) => s + a.quantity, 0)).toBe(100);
    expect(result[0].allocations[0].unsecured).toBe(true);
  });
  it("annulation libère uniquement l'affectation et garde l'OF à 100", () => {
    expect(sourceAvailable(supply, [{ ...allocations[0], cancelled: true }, allocations[1]])).toBe(75);
    expect(supply.quantity).toBe(100);
    expect(() => outstanding({ ...allocations[0], transferredQuantity: 61 })).toThrow();
  });
  it("une promesse existante tardive reste affectée, avec risque visible", () => {
    const result = proposeCoverage([demand], [{ ...supply, availableAt: "2026-10-01T00:00:00Z" }], allocations);
    expect(result[0].risks).toContain("LATE:of:100");
    expect(result[0].allocations).toEqual([]);
  });
});
describe("arrêt du parc pendant la planification", () => {
  const stopped = { ...resource, capacityEnabled: false };
  const attached: Resource = { ...resource, id: "poste:1", kind: "POSTE", capacityId: stopped.id };
  const backup = { ...resource, id: "machine:2", label: "Takumi" };
  const phase = task("fraisage", { eligibleResourceIds: [stopped.id, attached.id, backup.id] });
  const input = { tasks: [phase], resources: [stopped, attached, backup], dependencies: [], from };

  it.each([stopped.id, attached.id])("exclut la même machine arrêtée pour %s", id => {
    const result = schedule({ ...input, requested: [{ taskId: phase.id, earliestStart: from, resourceIds: [id] }] });
    expect(result.feasible).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ code: "NO_CAPACITY", taskId: phase.id }));
    expect(result.changes).toEqual([]);
  });

  it("propose uniquement la machine de secours qualifiée sans modifier l’affectation", () => {
    const result = schedule({ ...input, requested: [{ taskId: phase.id, earliestStart: from, autoAssign: true }] });
    expect(result.feasible).toBe(true);
    expect(result.changes[0].resourceIds).toEqual([backup.id]);
    expect(phase.resourceIds).toEqual([stopped.id]);
  });

  it("conserve la capacité si une panne est seulement signalée", () => {
    const reported = { ...resource, workshopIssue: { state: "BREAKDOWN" as const, since: from, operationId: phase.id } };
    expect(schedule({ ...input, resources: [reported], requested: [{ taskId: phase.id, earliestStart: from }] }).feasible).toBe(true);
  });
});

describe("capacité et surplus de découpe", () => {
  it("réserve 20 % sur l'opération et absorbe trois bruts supplémentaires dans la marge", () => {
    const operation = task("usiner", { quantity: 60 });
    const estimate = { ...operation.estimate!, remainingMinutes: 60, unitMinutes: 1 };
    expect(operationCapacityMinutes(operation, estimate)).toBe(72);
    expect(operationCapacityMinutes({ ...operation, cuttingSurplusPieces: 3 }, estimate)).toBe(72);
    expect(operationCapacityMinutes({ ...operation, cuttingSurplusPieces: 13 }, estimate)).toBe(73);
    expect(operationCapacityMinutes({ ...operation, source: "PROGRAMMING" }, estimate)).toBe(60);
  });

  it("intègre le dépassement dans la simulation sans réserver une seconde marge", () => {
    const base = task("usiner", { quantity: 60, cuttingSurplusPieces: 15 });
    const operation = { ...base, estimate: { ...base.estimate!, remainingMinutes: 60, unitMinutes: 1 } };
    const result = schedule({ tasks: [operation], resources: [resource], dependencies: [], from, reserveOperationMargin: true,
      requested: [{ taskId: operation.id, earliestStart: from }] });
    expect(result.feasible).toBe(true);
    expect(result.changes[0].after).toEqual({ start: from, end: "2026-09-07T07:15:00.000Z" });
    expect(operation.quantity).toBe(60);
  });
});

describe("placement manuel des phases", () => {
  const secondMachine = { ...resource, id: "machine:2" };
  const cut = task("cut");
  const machining = task("machining");
  const labour = task("labour", { resourceIds: [secondMachine.id], eligibleResourceIds: [secondMachine.id] });
  const edge = (predecessorId: string, successorId: string) => ({
    predecessorId, successorId, routeSequence: true, transferQuantity: null, releasedQuantity: 0, lagMinutes: 0,
  });

  it("engage seulement les phases posées, dans l’ordre de démarrage, avec deux machines en parallèle", () => {
    const later = "2026-09-07T07:00:00.000Z";
    const result = schedule({ tasks: [cut, machining, labour], resources: [resource, secondMachine], from,
      dependencies: [edge(cut.id, machining.id), edge(machining.id, labour.id)],
      limitToRequestedTasks: true, manualPlacement: true,
      requested: [{ taskId: cut.id, earliestStart: later }, { taskId: labour.id, earliestStart: from }],
    });
    expect(result.feasible).toBe(true);
    expect(result.changes.map(change => [change.taskId, change.after.start])).toEqual([[cut.id, later], [labour.id, later]]);
  });

  it("garde la contrainte de fin pour une dépendance explicite et le calendrier sur une machine partagée", () => {
    const input = { tasks: [cut, labour], resources: [resource, secondMachine], from,
      limitToRequestedTasks: true, manualPlacement: true,
      requested: [{ taskId: cut.id, earliestStart: from }, { taskId: labour.id, earliestStart: from }],
    };
    const explicit = schedule({ ...input, dependencies: [{ ...edge(cut.id, labour.id), routeSequence: false }] });
    expect(explicit.feasible).toBe(true);
    expect(explicit.forecasts.labour.start).toBe(explicit.forecasts.cut.end);
    const sameMachine = schedule({ ...input, tasks: [cut, { ...labour, resourceIds: cut.resourceIds, eligibleResourceIds: cut.eligibleResourceIds }],
      dependencies: [edge(cut.id, labour.id)],
    });
    expect(sameMachine.feasible).toBe(true);
    expect(sameMachine.forecasts.labour.start).toBe(sameMachine.forecasts.cut.end);
  });

  it("refuse de déplacer une phase après le début du successeur engagé, même avec une phase entre les deux", () => {
    const committed = { start: "2026-09-07T07:00:00.000Z", end: "2026-09-07T09:00:00.000Z" };
    const result = schedule({ tasks: [cut, machining, { ...labour, locked: true, commitment: "COMMITTED", committed }],
      resources: [resource, secondMachine], dependencies: [edge(cut.id, machining.id), edge(machining.id, labour.id)],
      from, limitToRequestedTasks: true, manualPlacement: true, requested: [{ taskId: cut.id, earliestStart: "2026-09-07T08:00:00.000Z" }],
    });
    expect(result.feasible).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ code: "LOCKED_DEPENDENCY", taskId: labour.id }));
  });
});

describe("planning central — estimation explicable", () => {
  const base = { contextKey: "R:C:FRAISAGE:DMU:P1", routingSetupMinutes: 60, routingUnitMinutes: 10, quantity: 100,
    good: 20, scrap: 5, rework: 2, setupCompletedMinutes: 30, observations: [] };
  it("sépare réglage restant, pièces restant à traiter et reprises", () => {
    expect(estimateDuration(base)).toMatchObject({ remainingMinutes: 800, confidence: "INITIAL", provenance: "ROUTING" });
  });
  it("apprend sur les 20 observations validées comparables, avec médiane robuste", () => {
    const observations = Array.from({ length: 30 }, (_, i) => ({ id: String(i), contextKey: base.contextKey, validated: true,
      recordedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(), productiveMinutes: i === 29 ? 999999 : 80,
      quantity: 10, setupMinutes: null }));
    const result = estimateDuration({ ...base, observations });
    expect(result.observations).toBe(20);
    expect(result.unitMinutes).toBeCloseTo(8.4);
    expect(result.dispersionMinutes).toBe(0);
    expect(result.confidence).toBe("CONSOLIDATED");
  });
  it("exclut ancien contexte, ambiguïté et données non validées; correction rejouable", () => {
    const o = { id: "1", contextKey: base.contextKey, validated: true, recordedAt: from, productiveMinutes: 60, quantity: 10, setupMinutes: null };
    const result = estimateDuration({ ...base, observations: [o, { ...o, id: "2", contextKey: "old" },
      { ...o, id: "3", excludedReason: "LEGACY_MIXED_TIME" }, { ...o, id: "4", validated: false }] });
    expect(result.observations).toBe(1);
    expect(result.excluded).toHaveLength(3);
    expect(estimateDuration({ ...base, observations: [{ ...o, excludedReason: "CANCELLED" }] }).provenance).toBe("ROUTING");
  });
  it("le réel courant est provisoire et ne devient pas historique implicitement", () => {
    const result = estimateDuration({ ...base, current: { productiveMinutes: 100, attributableQuantity: 20 } });
    expect(result.provisional).toBe(true);
    expect(result.observations).toBe(0);
    expect(result.unitMinutes).toBeCloseTo(6.666666);
  });
});
describe("planning central — contraintes et engagement", () => {
  it("explique le poste absent et reprend cette cause dans le prérequis aval", () => {
    const issue={code:"WORKSTATION_NOT_CONFIGURED",message:"Aucun poste de travail configuré pour Découpe.",actionPath:"/administration/erp-settings?setup=machines&view=postes"};
    const cut=task("cut",{label:"DECOUPE",resourceIds:[],eligibleResourceIds:[],resourceIssues:[issue]}),mill=task("mill");
    const result=schedule({tasks:[cut,mill],resources:[resource],from,
      dependencies:[{predecessorId:"cut",successorId:"mill",transferQuantity:null,releasedQuantity:0,lagMinutes:0}],
      requested:[{taskId:"cut",earliestStart:from},{taskId:"mill",earliestStart:from}]});
    expect(result.feasible).toBe(false);
    expect(result.conflicts.find(c=>c.taskId==='cut')).toMatchObject({code:issue.code,message:issue.message});
    expect(result.conflicts.find(c=>c.taskId==='mill')?.message).toContain(issue.message);
    expect(result.conflicts.some(c=>c.code==='RESOURCE_NOT_QUALIFIED')).toBe(false);
  });
  it("réutilise le même poste de contrôle entre OF sans chevauchement ni engagement", () => {
    const poste={...resource,id:"poste:controle",kind:"POSTE" as const,capacityId:"poste:controle"};
    const tasks=[1,2].map(ofId=>task(`control-${ofId}`,{ofId,resourceIds:[poste.id],eligibleResourceIds:[poste.id]}));
    const before=JSON.stringify(tasks);
    const result=schedule({tasks,resources:[poste],dependencies:[],from,requested:tasks.map(t=>({taskId:t.id,earliestStart:from,autoAssign:true}))});
    expect(result.feasible).toBe(true);
    expect(Date.parse(result.forecasts['control-2'].start)).toBeGreaterThanOrEqual(Date.parse(result.forecasts['control-1'].end));
    expect(JSON.stringify(tasks)).toBe(before);
  });
  it("une machine et son poste partagent la capacité physique", () => {
    const poste = { ...resource, id:"poste:1", capacityId:resource.id, kind:"POSTE" as const };
    const fixed = task("running", {commitment:"STARTED",committed:{start:from,end:"2026-09-07T10:00:00.000Z"}});
    const pending = task("pending", {resourceIds:[poste.id],eligibleResourceIds:[poste.id]});
    const result = schedule({tasks:[fixed,pending],resources:[resource,poste],dependencies:[],from,
      requested:[{taskId:pending.id,earliestStart:from}]});
    expect(result.feasible).toBe(true);
    expect(result.changes[0].after.start).toBe("2026-09-08T06:00:00.000Z");
  });
  it("choisit automatiquement la machine qualifiée qui termine le plus tôt, sans déplacer l’encours", () => {
    const alternative = { ...resource, id:"machine:2" };
    const fixed = task("running", {commitment:"STARTED",committed:{start:from,end:"2026-09-07T10:00:00.000Z"}});
    const pending = task("auto", {eligibleResourceIds:[resource.id,alternative.id]});
    const result = schedule({tasks:[fixed,pending],resources:[resource,alternative],dependencies:[],from,
      requested:[{taskId:pending.id,earliestStart:from,autoAssign:true}]});
    expect(result.feasible).toBe(true);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0].resourceIds).toEqual([alternative.id]);
    expect(result.changes[0].after.start).toBe(from);
    expect(fixed.committed?.end).toBe("2026-09-07T10:00:00.000Z");
  });
  it("départage les machines de façon stable et ne choisit jamais une machine non qualifiée", () => {
    const a={...resource,id:"machine:a"},b={...resource,id:"machine:b"},c={...resource,id:"machine:0"};
    const t=task("auto",{resourceIds:[],eligibleResourceIds:[b.id,a.id]});
    const calculate=(resources:Resource[])=>schedule({tasks:[t],resources,dependencies:[],from,
      requested:[{taskId:t.id,earliestStart:from,autoAssign:true}]});
    expect(calculate([b,a,c]).changes[0].resourceIds).toEqual([a.id]);
    expect(calculate([c,a,b])).toEqual(calculate([b,a,c]));
    expect(calculate([c]).feasible).toBe(false);
  });
  it("répartit plusieurs OF par priorité puis échéance avec une capacité commune", () => {
    const tasks=[task("ordinary"),task("urgent",{priority:3}),task("due",{due:from})];
    const result=schedule({tasks,resources:[resource],dependencies:[],from,
      requested:tasks.map(t=>({taskId:t.id,earliestStart:from,autoAssign:true}))});
    expect(result.feasible).toBe(true);
    expect(result.changes.map(change=>change.taskId)).toEqual(["urgent","due","ordinary"]);
    expect(Date.parse(result.forecasts.due.start)).toBeGreaterThanOrEqual(Date.parse(result.forecasts.urgent.end));
  });
  it("découpe et programme parallèles, fraisage après les deux", () => {
    const resources = [resource, { ...resource, id: "person:1", kind: "PERSON" as const }];
    const tasks = [task("cut"), task("program", { resourceIds: ["person:1"], eligibleResourceIds: ["person:1"] }), task("mill")];
    const result = schedule({ tasks, resources, from, dependencies: ["cut", "program"].map(id => ({
      predecessorId: id, successorId: "mill", transferQuantity: null, releasedQuantity: 0, lagMinutes: 0 })),
      requested: tasks.map(t => ({ taskId: t.id, earliestStart: from })) });
    expect(result.feasible).toBe(true);
    expect(result.forecasts.cut.start).toBe(result.forecasts.program.start);
    expect(result.forecasts.mill.start).toBe(result.forecasts.cut.end);
    expect(tasks.every(t => t.committed === null)).toBe(true);
  });
  it("ne déplace ni les opérations commencées ni les verrous", () => {
    const fixed = task("running", { commitment: "STARTED", committed: { start: from, end: "2026-09-07T08:00:00.000Z" } });
    const result = schedule({ tasks: [fixed, task("new")], resources: [resource], dependencies: [], from,
      requested: [{ taskId: "new", earliestStart: from }] });
    expect(result.changes[0].after.start).toBe(fixed.committed!.end);
    expect(result.changes).toHaveLength(1);
  });
  it('uses the real completion of a prerequisite even without a committed slot',()=>{
    const parent=task('program',{commitment:'DONE',actual:{end:from}}),child=task('mill');
    const result=schedule({tasks:[parent,child],resources:[resource],from,dependencies:[{predecessorId:'program',successorId:'mill',transferQuantity:null,releasedQuantity:0,lagMinutes:0}],requested:[{taskId:'mill',earliestStart:from}]});
    expect(result.feasible).toBe(true);expect(result.forecasts.mill.start).toBe(from);
  });
  it("transfert partiel débloque uniquement lorsque la quantité autorisée est libérée", () => {
    const parent = task("cut", { resourceIds: [] }), child = task("mill");
    const run = (releasedQuantity: number) => schedule({ tasks: [parent, child], resources: [resource], from,
      dependencies: [{ predecessorId: "cut", successorId: "mill", transferQuantity: 20, releasedQuantity, lagMinutes: 0 }],
      requested: [{ taskId: "mill", earliestStart: from }] });
    expect(run(19).feasible).toBe(false);
    expect(run(20).feasible).toBe(true);
  });
  it("rejette les cycles, durées absentes et ressources non qualifiées", () => {
    const tasks = [task("a"), task("b")];
    const cycle = schedule({ tasks, resources: [resource], from, requested: tasks.map(t => ({ taskId: t.id, earliestStart: from })),
      dependencies: [["a", "b"], ["b", "a"]].map(([predecessorId, successorId]) => ({ predecessorId, successorId, transferQuantity: null, releasedQuantity: 0, lagMinutes: 0 })) });
    expect(cycle.conflicts[0].code).toBe("DEPENDENCY_CYCLE");
    const unknown = schedule({ tasks: [task("draft", { estimate: null })], resources: [], dependencies: [], from,
      requested: [{ taskId: "draft", earliestStart: from }] });
    expect(unknown.conflicts[0].code).toBe("DURATION_MISSING");
  });
  it("consomme des heures ouvertes sans traverser la réservation d'une autre opération", () => {
    expect(capacitySlot([resource], new Map(), Date.parse(from), 300)?.end).toBe("2026-09-08T07:00:00.000Z");
    const occupied = new Map([[resource.id, [{ start: "2026-09-07T08:00:00.000Z", end: "2026-09-07T09:00:00.000Z" }]]]);
    expect(capacitySlot([resource], occupied, Date.parse(from), 300)?.start).toBe("2026-09-07T09:00:00.000Z");
  });
});
describe("planning central — ready upstream and pending downstream", () => {
  it("uses the actual supplier material return when scheduling the downstream phase",()=>{
    const returned="2026-09-07T07:15:00.000Z";
    const external=task("external",{view:"external",quantity:10,commitment:"DONE",resourceIds:[],
      external:{packages:[],supplierMaterialOrders:[{operationId:"external",orderId:"order",orderCode:"BCF-1",
        orderLineId:"line",supplierId:"supplier",supplierName:"Fournisseur",planned:10,returned:10,released:10,
        sentAt:"2026-09-04T10:00:00.000Z",promisedDate:null,leadDays:2,lastReturnAt:returned}],
        fullReadyAt:returned,firstBatchReadyAt:returned,issues:[]}});
    const downstream=task("control",{quantity:10});
    const result=schedule({tasks:[external,downstream],resources:[resource],from,
      dependencies:[{predecessorId:external.id,successorId:downstream.id,transferQuantity:null,releasedQuantity:10,lagMinutes:0}],
      requested:[{taskId:downstream.id,earliestStart:from}]});
    expect(result.feasible).toBe(true);
    expect(result.forecasts.control.start).toBe(returned);
    expect(external.actual).toBeNull();
  });
  const dependencies = ["cut", "turn", "external", "control", "pack"].slice(1).map((id, i) => ({
    predecessorId: ["cut", "turn", "external", "control"][i], successorId: id,
    transferQuantity: null, releasedQuantity: 0, lagMinutes: 0,
  }));
  const chain = (patch: Partial<CentralTask> = {}) => [task("cut"), task("turn"),
    task("external", { view: "external", resourceIds: [], eligibleResourceIds: [],
      external: { packages: [], fullReadyAt: null, firstBatchReadyAt: null, issues: [] }, ...patch }),
    task("control"), task("pack")];
  const run = (tasks: CentralTask[], ids = ["cut"]) => schedule({ tasks, dependencies, resources: [resource], from,
    requested: ids.map(taskId => ({ taskId, earliestStart: from })) });

  it("allows cutting and turning while an unrequested future treatment remains undated", () => {
    const tasks = chain(), before = JSON.stringify(tasks), result = run(tasks);
    expect(result.feasible).toBe(true);
    expect(result.changes.map(change => change.taskId)).toEqual(["cut", "turn"]);
    expect(Object.keys(result.forecasts)).toEqual(["cut", "turn"]);
    expect(result.conflicts.map(c => [c.taskId, c.code, c.blocking])).toEqual([
      ["external", "EXTERNAL_RETURN_UNAVAILABLE", false],
      ["control", "PREDECESSOR_UNAVAILABLE", false],
      ["pack", "PREDECESSOR_UNAVAILABLE", false],
    ]);
    expect(JSON.stringify(tasks)).toBe(before);
    expect(run(tasks)).toEqual(result);
  });
  it("keeps an explicitly requested treatment or successor blocking", () => {
    for (const requested of [["cut", "external"], ["cut", "control"], ["cut", "turn", "external", "control", "pack"]]) {
      const result = run(chain(), requested);
      expect(result.feasible).toBe(false);
      expect(result.conflicts.some(c => requested.includes(c.taskId) && c.blocking !== false)).toBe(true);
    }
  });
  it.each([
    { commitment: "COMMITTED" as const, committed: { start: from, end: "2026-09-08T07:00:00.000Z" } },
    { locked: true }, { commitment: "STARTED" as const }, { actual: { start: from } },
    { good: 1 }, { released: 1 },
  ])("never downgrades an existing or real downstream commitment: %j", patch => {
    const result = run(chain(patch));
    expect(result.feasible).toBe(false);
    expect(result.conflicts.find(c => c.taskId === "external")?.blocking).not.toBe(false);
    expect(result.changes.some(c => c.taskId === "external")).toBe(false);
  });
  it("keeps missing material for the requested cutting operation blocking", () => {
    const tasks = chain(); tasks[0] = task("cut", { blockers: ["Material not physically available"] });
    const result = run(tasks);
    expect(result.feasible).toBe(false);
    expect(result.changes).toEqual([]);
    expect(result.conflicts[0]).toMatchObject({ taskId: "cut", code: "PREREQUISITE_MISSING" });
    expect(result.conflicts[0].blocking).not.toBe(false);
  });
  it("keeps a previously planned downstream successor blocking when its prerequisite has no date", () => {
    const tasks = chain();
    tasks[3] = task("control", { commitment: "COMMITTED", committed: { start: "2026-09-08T07:00:00.000Z", end: "2026-09-08T09:00:00.000Z" } });
    const result = run(tasks);
    expect(result.feasible).toBe(false);
    expect(result.conflicts.find(c => c.taskId === "control")?.blocking).not.toBe(false);
    expect(tasks[3].committed?.start).toBe("2026-09-08T07:00:00.000Z");
  });
  it("does not turn invalid dates, qualifications or dependency cycles into warnings", () => {
    const tasks = [task("cut"), task("turn", { resourceIds: ["machine:unknown"] })];
    const base = { tasks, resources: [resource], from, requested: [{ taskId: "cut", earliestStart: from }], dependencies: dependencies.slice(0, 1) };
    const invalid = schedule({ ...base, tasks: [task("cut"), task("turn", { earliestStart: "invalid" })] });
    expect(invalid.feasible).toBe(false);
    expect(invalid.conflicts.find(c => c.code === "DATE_INVALID")?.blocking).not.toBe(false);
    const unqualified = schedule({ ...base, tasks: [task("cut"), task("turn", { eligibleResourceIds: [] })] });
    expect(unqualified.feasible).toBe(false);
    expect(unqualified.conflicts.find(c => c.code === "RESOURCE_NOT_QUALIFIED")?.blocking).not.toBe(false);
    const cycle = schedule({ ...base, dependencies: [...base.dependencies, { ...base.dependencies[0], predecessorId: "turn", successorId: "cut" }] });
    expect(cycle.feasible).toBe(false);
    expect(cycle.conflicts.every(c => c.blocking !== false)).toBe(true);
  });
});

describe("planning central — temps civil", () => {
  it("respecte le passage à l'heure d'hiver: une heure locale répétée vaut 120 minutes", () => {
    const windows = expandCalendar({ timezone: "Europe/Paris", shifts: [{ weekday: 0, startMinute: 120, endMinute: 180 }],
      closures: [], closedDates: [] }, "2026-10-25T00:00:00Z", "2026-10-25T04:00:00Z");
    expect(windows).toEqual([{ start: "2026-10-25T00:00:00.000Z", end: "2026-10-25T02:00:00.000Z" }]);
  });
  it("l'heure locale sautée au printemps ne crée aucune capacité", () => {
    expect(expandCalendar({ timezone: "Europe/Paris", shifts: [{ weekday: 0, startMinute: 120, endMinute: 180 }],
      closures: [], closedDates: [] }, "2026-03-29T00:00:00Z", "2026-03-29T04:00:00Z")).toEqual([]);
  });
  it("cinq jours ouvrés fournisseur respectent fermeture et changement d'année", () => {
    expect(addWorkingDays("2026-12-28T08:00:00.000Z", 5, "Europe/Paris", ["2027-01-01"])).toBe("2027-01-05T08:00:00.000Z");
    expect(addWorkingDays("2026-10-23T06:00:00.000Z", 1, "Europe/Paris")).toBe("2026-10-26T07:00:00.000Z");
  });
});

it("pondère les minutes atelier du jour, conserve la cadence et reprend la cadence normale le lendemain", () => {
  const availability = [
    {start:"2026-09-07T07:00:00.000Z",end:"2026-09-07T13:00:00.000Z"},
    {start:"2026-09-08T07:00:00.000Z",end:"2026-09-08T13:00:00.000Z"},
  ];
  const machine = {id:"machine:01",kind:"MACHINE" as const,label:"Tour",timezone:"Europe/Paris",version:"1",availability};
  const staffed = {...machine,staffing:{...availability[0],effectiveRate:.5}};
  expect(capacitySlot([staffed],new Map(),Date.parse(availability[0].start),240)).toEqual({
    start:availability[0].start,end:"2026-09-08T08:00:00.000Z",
  });
  const closed = {...staffed,staffing:{...availability[0],effectiveRate:0}};
  expect(capacitySlot([closed],new Map(),Date.parse(availability[0].start),60)).toEqual({
    start:availability[1].start,end:"2026-09-08T08:00:00.000Z",
  });
});

it("programme 9 h avec chauffe et pauses, et 6 h seulement pour les deux tours ciblés", () => {
  const milling = machineProductionShifts(machineWorkingMinutes("MCH-000011","MILLING"));
  expect(milling).toEqual([
    {startMinute:480,endMinute:600}, {startMinute:615,endMinute:720},
    {startMinute:810,endMinute:960}, {startMinute:975,endMinute:1140},
  ]);
  expect(machineWorkingMinutes("MCH-000011","TURNING",undefined,"Autre tour")).toBe(540);
  expect(machineWorkingMinutes("MCH-000200","TURNING",undefined,"Hurco TM6 01")).toBe(360);
  expect(machineWorkingMinutes("MCH-000199","TURNING",undefined,"Hurco TMX8i 01")).toBe(360);
  expect(machineWorkingMinutes("MCH-000201","TURNING",undefined,"Hurco TM60 01")).toBe(540);
  expect(machineWorkingMinutes("MCH-000200","TURNING",{dailyMinutes:540,byMachineCode:{"MCH-000200":300}},"Hurco TM6 01")).toBe(300);
  const turning = machineProductionShifts(machineWorkingMinutes("MCH-000011","TURNING",undefined,"Hurco TM6"));
  expect(turning.at(-1)?.endMinute).toBe(945);
  expect(turning.reduce((minutes,shift)=>minutes+shift.endMinute-shift.startMinute,0)).toBe(360);
  expect(machineWorkingMinutes("MCH-000012","TURNING",{dailyMinutes:540,byMachineCode:{"MCH-000012":300}})).toBe(300);
});

it("favorise un autre client à échéance égale et laisse le premier occuper la capacité restante", () => {
  const a = task("a",{clientId:"A",clientDependencyCurrentPct:80,clientDependencyTargetPct:25});
  const b = task("b",{clientId:"B",clientDependencyCurrentPct:10,clientDependencyTargetPct:40});
  const high = task("high",{clientId:"A",priority:3,clientDependencyTargetPct:25});
  const simulate = (tasks: CentralTask[]) => schedule({ tasks, resources:[resource],dependencies:[],from,
    requested:tasks.map(t=>({taskId:t.id,earliestStart:from})) });
  const result = simulate([a,b]);
  expect(result.feasible).toBe(true);
  expect(result.forecasts.b.start).toBe(from);
  expect(result.forecasts.a.start).toBe(result.forecasts.b.end);
  expect(simulate([b,high]).forecasts.high.start).toBe(from);
  expect(simulate([a]).forecasts.a.start).toBe(from);
});

it("répartit deux échéances différentes si elles restent tenables et protège le délai d’une phase aval", () => {
  const a = task("a",{clientId:"A",clientDependencyCurrentPct:80,clientDependencyTargetPct:25, due:"2026-09-07T10:00:00Z"});
  const b = task("b",{clientId:"B",clientDependencyCurrentPct:10,clientDependencyTargetPct:40, due:"2026-09-08T10:00:00Z"});
  const simulate = (tasks: CentralTask[], dependencies: Parameters<typeof schedule>[0]["dependencies"] = []) =>
    schedule({tasks, resources:[resource], dependencies, from, requested:tasks.map(t=>({taskId:t.id,earliestStart:from}))});
  expect(simulate([a,b]).forecasts.b.start).toBe(from);
  expect(simulate([{...a,due:"2026-09-07T08:00:00Z"},b]).forecasts.a.start).toBe(from);
  const child = task("packing",{view:"cutting",due:"2026-09-07T10:00:00Z"});
  const edge = {predecessorId:"a",successorId:"packing",transferQuantity:null,releasedQuantity:0,lagMinutes:0};
  const fixedResource = {...resource,id:"other",kind:"POSTE" as const};
  const input = {tasks:[a,b,{...child,eligibleResourceIds:["other"],resourceIds:["other"]}], resources:[resource,fixedResource],
    dependencies:[edge],from,requested:[a,b].map(t=>({taskId:t.id,earliestStart:from}))};
  expect(schedule(input).forecasts.a.start).toBe(from);
});

describe("disponibilité des sous-ensembles", () => {
  const mount = task("montage", {ofId: 2, priority: 3, resourceIds: ["machine:2"], eligibleResourceIds: ["machine:2"]})
  const slot = {start: from, end: "2026-09-07T06:45:00.000Z"}
  const component = task("pièce", {ofId: 1, forecast: slot})
  const link = {predecessorId: component.id, successorId: mount.id, lagMinutes: 0,
    componentSupply: true, releasedQuantity: 0, transferQuantity: null}
  const input = {tasks:[mount, component], from, resources:[resource, {...resource,id:"machine:2"}],
    dependencies:[link],limitToRequestedTasks:true,requested:[{taskId: mount.id, earliestStart:from}]}
  it("ne traite jamais une projection seule comme une pièce engagée",()=>{
    for(const manualPlacement of [true,false]){
      const alone = schedule({...input,manualPlacement})
      expect(alone.feasible).toBe(false)
      expect(alone.conflicts[0].code).toBe("PREDECESSOR_UNAVAILABLE")
      const together = schedule({...input,manualPlacement,requested:[...input.requested,{taskId:component.id,earliestStart:from}]})
      expect(together.feasible).toBe(true)
      expect(together.forecasts[component.id].end).toBe(together.forecasts[mount.id].start)
    }
  })
  it("refuse de déplacer les composants après un montage déjà réservé hors sélection",()=>{
    const result = schedule({...input,manualPlacement:true,tasks:[component,{...mount,commitment:"COMMITTED",committed:slot}],
      requested:[{taskId:component.id,earliestStart:slot.end}]})
    expect(result.feasible).toBe(false)
    expect(result.conflicts.map(c=>c.code)).toContain("LOCKED_DEPENDENCY")
  })
})

it("isole un montage historique hors de la sélection",()=>{
  const fixed = {commitment:"COMMITTED" as const,committed:{start:from,end:"2026-09-07T06:45:00.000Z"}}
  const result=schedule({tasks:[task("a",fixed),task("b",fixed),task("c")],resources:[resource],from,
    dependencies:[{predecessorId:"a", successorId:"b",transferQuantity:null,releasedQuantity:0,lagMinutes:0,componentSupply:true}],
    requested:[{taskId:"c",earliestStart:from}],limitToRequestedTasks:true})
  expect(result.feasible).toBe(true)
  expect(result.changes.map(c=>c.taskId)).toEqual(["c"])
})

describe("Série d’usinage sur deux OF", () => {
  const phase = {
    leader:"left",follower:"right",baseNumber:"OF1",additionalNumber:"OF2",
    baseOfId:1,additionalOfId:2,baseQuantity:10,additionalQuantity:4,phase:20,groupId:"series",
  };
  const make = (left:boolean) => {
    const quantity=left?10:4;
    const id=left?phase.leader:phase.follower;
    return task("op:"+id,{operationId:id,ofId:left?1:2,quantity,machiningSeries:phase,
      estimate:estimateDuration({contextKey:id,routingSetupMinutes:10,routingUnitMinutes:2,
        quantity,good:0,scrap:0,rework:0,observations:[]})});
  };
  const a=make(true),b=make(false);
  const input={tasks:[a,b],resources:[resource],dependencies:[],from,
    requested:[{taskId:b.id,earliestStart:from,autoAssign:true}]};
  it("réserve une seule fois les 10 minutes de réglage et les 14 pièces",()=>{
    const result=schedule(input);
    expect(result.feasible).toBe(true);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0].taskId).toBe(a.id);
    expect(result.forecasts[b.id]).toEqual(result.forecasts[a.id]);
    expect(Date.parse(result.forecasts[b.id].end)-Date.parse(from)).toBe(38*60000);
    expect(result.affected).toEqual([a.id,b.id]);
    expect(a.quantity).toBe(10);
  });
  it("respecte la seconde disponibilité, les deux calendriers et les qualifications",()=>{
    const later="2026-09-07T07:00:00.000Z";
    const result=schedule({...input,tasks:[a,{...b,earliestStart:later}]});
    expect(result.forecasts[a.id].start).toBe(later);
    const singleQualified=schedule({...input,resources:[{...resource,qualifiedTaskIds:[a.id]}]});
    expect(singleQualified.feasible).toBe(false);
    expect(schedule({...input,tasks:[b]}).feasible).toBe(false);
  });
  it("refuse deux affectations incompatibles et ne fusionne aucune liaison simple",()=>{
    const conflict=schedule({...input,requested:[a,b].map((t,index)=>({taskId:t.id,resourceIds:["machine:"+index],earliestStart:from}))});
    expect(conflict.conflicts[0].code).toBe("MACHINING_SERIES_RESOURCE_CONFLICT");
    const plain=schedule({...input,tasks:[a,b].map(t=>({...t,machiningSeries:undefined})),
      requested:[a,b].map(t=>({taskId:t.id,autoAssign:true,earliestStart:from}))});
    expect(plain.changes).toHaveLength(2);
  });
});
