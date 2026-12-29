import { describe, it, expect } from "vitest";
import { externalCompletion, promiseEnd } from "./external-schedule";
import { expandCalendar } from "./central-calendar";
import { schedule } from "./central-scheduler";
import type { CentralTask, Resource } from "../types/planning-central.types";
import type { ExternalServicePreparation, SubcontractFlow } from "../../subcontract/subcontract-flow.types";
const from = "2026-09-14T06:00:00.000Z",
  to = "2026-10-10T20:00:00.000Z";
const supplier: Resource = {
  id: "supplier:s",
  kind: "SUPPLIER",
  label: "Traitement",
  version: "1",
  timezone: "Europe/Paris",
  availability: expandCalendar(
    {
      timezone: "Europe/Paris",
      shifts: [1, 2, 3, 4, 5].map((weekday) => ({
        weekday,
        startMinute: 480,
        endMinute: 960,
      })),
      closures: [],
      closedDates: ["2026-09-16"],
    },
    from,
    to,
  ),
};
const flow: SubcontractFlow = {
  packageId: "p",
  operationId: "external",
  ofId: 1,
  supplierId: "s",
  supplierName: "Traitement",
  orderId: "order",
  orderCode: "CF",
  orderLineId: "line",
  unit: "u",
  planned: 100,
  issued: 100,
  returned: 40,
  custody: 60,
  released: 40,
  transferred: 40,
  promisedDate: "2026-09-23",
  promiseSource: "LINE",
  departedAt: from,
  lastReturnAt: from,
  status: "SENT",
  returns: [],
  version: "v1",
};
const task = (id: string, patch: Partial<CentralTask> = {}): CentralTask => ({
  id,
  source: "OPERATION",
  operationId: id,
  programmingId: null,
  ofId: 1,
  orderId: null,
  ofNumber: "OF1",
  reference: "P",
  revision: "A",
  label: id,
  view: "machines",
  internal: false,
  internalPurpose: null,
  quantity: 100,
  good: 0,
  scrap: 0,
  rework: 0,
  released: 0,
  resourceIds: ["machine:m"],
  eligibleResourceIds: ["machine:m"],
  committed: null,
  forecast: null,
  actual: null,
  commitment: "FORECAST",
  locked: false,
  readiness: "READY",
  blockers: [],
  earliestStart: from,
  due: null,
  priority: 0,
  createdAt: from,
  version: "1",
  estimate: {
    policy: "TEST",
    setupMinutes: 0,
    unitMinutes: 1,
    remainingMinutes: 100,
    provenance: "ROUTING",
    confidence: "INITIAL",
    observations: 0,
    dispersionMinutes: null,
    provisional: true,
    excluded: [],
  },
  ...patch,
});
const external = () =>
  task("external", {
    view: "external",
    resourceIds: ["supplier:s"],
    eligibleResourceIds: ["supplier:s"],
    external: {
      packages: [flow],
      fullReadyAt: null,
      firstBatchReadyAt: from,
      issues: [],
    },
  });
const machine: Resource = { ...supplier, id: "machine:m", kind: "MACHINE" };
describe("retours externes et effets sur la suite", () => {
  it.each([
    { departedAt: from, issued: 0, returned: 0 },
    { departedAt: null, issued: 1, returned: 0 },
    { departedAt: null, issued: 0, returned: 1 },
  ])("never defers an incomplete external step with real supplier activity: %j", activity => {
    const upstream = task("cut"), downstream = external();
    downstream.external!.packages = [{ ...flow, ...activity, planned: 40, released: 0, transferred: 0 }];
    const result = schedule({ tasks: [upstream, downstream], resources: [machine, supplier], from,
      dependencies: [{ predecessorId: upstream.id, successorId: downstream.id, transferQuantity: null, releasedQuantity: 0, lagMinutes: 0 }],
      requested: [{ taskId: upstream.id, earliestStart: from }] });
    expect(result.feasible).toBe(false);
    expect(result.conflicts.find(c => c.taskId === downstream.id)?.blocking).not.toBe(false);
    expect(result.changes.map(c => c.taskId)).toEqual([upstream.id]);
  });
  it("compte cinq jours ouvrés après le départ en excluant fermeture et week-end", () =>
    expect(
      externalCompletion(
        [{ ...flow, promisedDate: null }],
        100,
        from,
        [supplier],
        from,
      ).fullReadyAt,
    ).toBe("2026-09-22T14:00:00.000Z"));
  it("respecte la base du délai puis la promesse explicite, même pendant une fermeture", () => {
    const projection = (basis:"CALENDAR"|"WORKING", promisedDate:string|null=null) =>
      externalCompletion([{...flow,departedAt:from, promisedDate, leadDays:5, leadBasis:basis}],100,from,[supplier],from).fullReadyAt;
    expect(projection("CALENDAR")).toBe("2026-09-19T22:00:00.000Z");
    expect(projection("WORKING")).toBe("2026-09-22T14:00:00.000Z");
    expect(projection("WORKING","2026-09-16")).toBe("2026-09-16T22:00:00.000Z");
    expect(projection("CALENDAR","2026-09-16")).toBe(projection("WORKING","2026-09-16"));
  });
  it("cale le délai sur le dernier envoi ou sur la disponibilité du solde encore à l’atelier", () => {
    const next = "2026-09-24T06:00:00.000Z";
    const split = {...flow, issued:40, custody:0, promisedDate:null, leadDays:3};
    expect(externalCompletion([split],100,next,[supplier],from).fullReadyAt)
      .toBe("2026-09-29T14:00:00.000Z");
    expect(externalCompletion([{...split,promisedDate:"2026-09-23"}],100,next,[supplier],from).fullReadyAt).toBeNull();
    const dispatched = {...flow, lastDepartedAt:next, promisedDate:null, leadDays:3};
    expect(externalCompletion([dispatched],100,from,[supplier],from).fullReadyAt)
      .toBe("2026-09-29T14:00:00.000Z");
    expect(externalCompletion([split],100,from,[supplier],next).fullReadyAt)
      .toBe("2026-09-29T14:00:00.000Z");
  });
  it("écarte une promesse qui expire à l’instant du départ et une quantité perdue", () => {
    const due = promiseEnd("2026-09-23","Europe/Paris");
    expect(externalCompletion([{...flow,departedAt:due}],100,due,[supplier],from).fullReadyAt).toBeNull();
    const settled = {...flow,returned:99,released:99,lost:1,custody:0,status:"CLOSED"};
    expect(externalCompletion([settled],100,from,[supplier],from).fullReadyAt).toBeNull();
  });
  it("retient le dernier instant parmi les retours saisis dans plusieurs fuseaux", () => {
    const done = {...flow,returned:100,released:100,custody:0};
    const last = "2026-09-18T18:00:00.000Z";
    const first = "2026-09-18T19:00:00.000+02:00";
    expect(externalCompletion([{...done,lastReturnAt:first},{...done,lastReturnAt:last}],200,from,[supplier],from).fullReadyAt)
      .toBe(last);
  });
  it("convertit une promesse à la fin du jour local, y compris aux changements d’heure", () => {
    expect(promiseEnd("2026-03-29", "Europe/Paris")).toBe(
      "2026-03-29T22:00:00.000Z",
    );
    expect(promiseEnd("2026-10-25", "Europe/Paris")).toBe(
      "2026-10-25T23:00:00.000Z",
    );
  });
  it("une promesse dépassée ne devient pas une nouvelle estimation silencieuse", () =>
    expect(
      externalCompletion(
        [{ ...flow, promisedDate: "2026-09-10" }],
        100,
        from,
        [supplier],
        from,
      ),
    ).toMatchObject({
      fullReadyAt: null,
      issues: [expect.stringContaining("nouvelle promesse")],
    }));
  it("une libération qualité manquante empêche de promettre le solde", () =>
    expect(
      externalCompletion(
        [{ ...flow, released: 20 }],
        100,
        from,
        [supplier],
        from,
      ).fullReadyAt,
    ).toBeNull());
  it("un transfert 40/100 ne masque pas le retour du solde quand on déplace seulement la suite", () => {
    const result = schedule({
      tasks: [external(), task("next")],
      resources: [supplier, machine],
      dependencies: [
        {
          predecessorId: "external",
          successorId: "next",
          transferQuantity: 20,
          releasedQuantity: 40,
          lagMinutes: 0,
        },
      ],
      from,
      requested: [{ taskId: "next", earliestStart: from }],
    });
    expect(result.feasible).toBe(true);
    expect(result.forecasts.next.start).toBe("2026-09-24T06:00:00.000Z");
  });
  it("un fournisseur ne monopolise pas une capacité machine", () => {
    const other = external();
    other.id = "other";
    other.external!.packages = [
      { ...flow, packageId: "other", departedAt: null },
    ];
    const first = external();
    first.external!.packages = [{ ...flow, departedAt: null }];
    const result = schedule({
      tasks: [first, other],
      resources: [supplier],
      dependencies: [],
      from,
      requested: [
        { taskId: "external", earliestStart: from },
        { taskId: "other", earliestStart: from },
      ],
    });
    expect(result.feasible).toBe(true);
    expect(result.forecasts.external).toEqual(result.forecasts.other);
  });
});

describe('saved purchasing forecasts before physical subcontracting',()=>{
  const preparation=(patch:Partial<ExternalServicePreparation>={}):ExternalServicePreparation=>({id:'prep',operationId:'external',
    purchaseId:'service',catalogueId:'offer',label:'Anodisation',supplierId:'s',supplierName:'Traitement',quantity:100,due:null,leadDays:3,orderLineIds:[],version:'1',...patch});
  it('uses the chosen working-day delay without inventing any shipped or received piece',()=>{
    const saved=preparation(),before=structuredClone(saved);
    expect(externalCompletion([],100,from,[supplier],from,[saved])).toEqual({fullReadyAt:'2026-09-18T14:00:00.000Z',issues:[]});
    expect(saved).toEqual(before);
  });
  it('places the operation and its successor before a supplier work package exists',()=>{
    const ext=external();ext.external={packages:[],preparations:[preparation()],issues:[],fullReadyAt:null,firstBatchReadyAt:null};
    const result=schedule({tasks:[ext,task('next')],resources:[supplier,machine],from,
      dependencies:[{predecessorId:'external',successorId:'next',lagMinutes:0,releasedQuantity:0,transferQuantity:null}],
      requested:[{taskId:'external',earliestStart:from}]});
    expect(result.feasible).toBe(true);expect(result.forecasts.next.start).toBe('2026-09-21T06:00:00.000Z');
    expect(ext.good).toBe(0);expect(ext.external.packages).toEqual([]);
  });
  it('counts only the unissued balance as a forecast and keeps quality blockers',()=>{
    const saved=preparation({quantity:120,orderLineIds:['line'],due:'2026-09-25'});
    expect(externalCompletion([flow],120,from,[supplier],from,[saved]).fullReadyAt).toBe('2026-09-25T22:00:00.000Z');
    expect(externalCompletion([{...flow,released:0}],120,from,[supplier],from,[saved]).fullReadyAt).toBeNull();
  });
  it('does not let one prestation or one supplier line cover a different required service',()=>{
    const one=preparation({orderLineIds:['line']});
    const two=preparation({id:'prep2',purchaseId:'second',due:'2026-09-28'});
    expect(externalCompletion([flow],100,from,[supplier],from,[one,two]).fullReadyAt).toBe('2026-09-28T22:00:00.000Z');
    expect(externalCompletion([flow],100,from,[supplier],from,[one,{...two,orderLineIds:['line']}]).issues).toContain('Une ligne fournisseur ne peut pas couvrir deux prestations.');
    expect(externalCompletion([flow],100,from,[supplier],from,[two]).fullReadyAt).toBeNull();
  });
  it('keeps the supplier actual return when all planned pieces are released, without consulting an expired estimate',()=>{
    const done={...flow,returned:100,released:100,lastReturnAt:'2026-09-15T10:00:00.000Z'};
    expect(externalCompletion([done],100,from,[],from,[preparation({orderLineIds:['line'],due:'2026-09-01'})]).fullReadyAt).toBe(done.lastReturnAt);
  });
  it('refuses invalid or unavailable forecasts instead of guessing five days',()=>{
    expect(externalCompletion([],100,from,[supplier],from,[preparation({leadDays:null})]).fullReadyAt).toBeNull();
    expect(externalCompletion([],100,from,[],from,[preparation()]).fullReadyAt).toBeNull();
    expect(externalCompletion([],100,from,[supplier],from,[preparation({due:'2026-09-10'})]).fullReadyAt).toBeNull();
    expect(externalCompletion([],100,'invalid',[supplier],from,[preparation()]).fullReadyAt).toBeNull();
    expect(externalCompletion([],100,from,[supplier],from,[preparation({quantity:99})]).fullReadyAt).toBeNull();
    expect(externalCompletion([],100,from,[supplier],from,[preparation()],['Choisir une prestation.']).fullReadyAt).toBeNull();
  });
  it('starts the additional forecast after the newly calculated predecessor, not the first historical shipment',()=>{
    const after='2026-09-24T06:00:00.000Z';
    expect(externalCompletion([flow],120,after,[supplier],from,[preparation({quantity:120,orderLineIds:['line'],leadDays:3})]).fullReadyAt).toBe('2026-09-29T14:00:00.000Z');
    expect(externalCompletion([{...flow,departedAt:null}],120,after,[supplier],from,[preparation({quantity:120,orderLineIds:['line'],leadDays:3})]).fullReadyAt).toBeNull();
    const old={...flow,returned:100,released:100,lastReturnAt:'2026-09-23T10:00:00.000Z'};
    expect(externalCompletion([old],120,after,[supplier],from,[preparation({quantity:120,orderLineIds:['line'],leadDays:3})]).fullReadyAt).toBe('2026-09-29T14:00:00.000Z');
  });
});
