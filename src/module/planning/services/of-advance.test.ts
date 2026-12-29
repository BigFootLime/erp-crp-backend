import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateDuration } from '../domain/central-estimation';
import type { CentralTask } from '../types/planning-central.types';
import type { AuditContext } from '../repository/planning.repository';

const ports = vi.hoisted(() => ({ query: vi.fn(), confirm: vi.fn(), snapshot: vi.fn(), sync: vi.fn(), audit: vi.fn(), bookings: vi.fn() }));
vi.mock('../../../config/database', () => ({default:{connect: async()=>({query:ports.query,release:vi.fn()})}}));
vi.mock('../repository/planning-command.repository', () => ({
  withPlanningCommand: (_a:unknown,_key:string,_name:string,_input:unknown,run:(tx:unknown)=>unknown) => run({query:ports.query}),
}));
vi.mock('../repository/of-advance.repository', () => ({ confirmAdvanceNeed: ports.confirm }));
vi.mock('../repository/planning-central.repository', () => ({
  readCentralSettings: async()=>({revision:'12',activation:'COMMIT'}), readCentralSnapshot: ports.snapshot,
  readCentralDependencies: async()=>[], readAdditionalCapacityBookings: ports.bookings,
}));
vi.mock('../repository/planning.repository', () => ({
  assertResourceSchedulable: vi.fn(), assertOperationResourceCompatible: vi.fn(), syncPlanningCoordinates: ports.sync,
}));
vi.mock('../../production/repository/machining-series.repository', () => ({activeSeriesLinks: async()=>[]}));
vi.mock('../../production/repository/production-preparation.repository', () => ({PROGRAMMING_ASSIGNEE_PREDICATE_SQL:''}));
vi.mock('../../production/repository/symmetric-of-split.repository', () => ({ readSymmetricOfMemberTx: async()=>null }));
vi.mock('../repository/cutting-surplus.repository', () => ({}));
vi.mock('../repository/recovery-planning-permission.repository', () => ({}));
vi.mock('../../audit-logs/repository/audit-logs.repository', () => ({repoInsertAuditLog: ports.audit}));
vi.mock('./client-urgency-scope', () => ({ scopeClientUrgency: (s:unknown)=>s,assertUrgencyResult: (r:unknown)=>r }));
import { previewOfAdvance, applyCentralSimulation, createOfAutoSimulation } from './planning-central.service';

const request = { ofId:56, token:'b'.repeat(64), revision:'12' };
const audit = {user_id:7} as AuditContext;
const slot = {start:'2027-03-24T07:00:00.000Z',end:'2027-03-24T09:00:00.000Z'};
const task: CentralTask = {id:'op:cut',operationId:'cut',ofId:56,ofNumber:'OF-56',programmingId:null,orderId:null,
  phase:10,source:'OPERATION',view:'cutting',label:'Découpe',reference:'F11',revision:'a',version:'v1',
  commitment:'COMMITTED',readiness:'READY',locked:false,internal:false,internalPurpose:null,actual:null,
  committed:{start:'2027-03-31T07:00:00.000Z',end:'2027-03-31T07:30:00.000Z'},forecast:null,
  estimate:estimateDuration({contextKey:'cut',routingSetupMinutes:0,routingUnitMinutes:1,quantity:25,good:0,scrap:0,rework:0,observations:[]}),
  quantity:25,good:0,scrap:0,rework:0,released:0,resourceIds:['machine:1'],eligibleResourceIds:['machine:1'],
  blockers:[],earliestStart:null,due:null,createdAt:slot.start,priority:1};
function snapshot(open=true) {
  return {revision:'12',activation:'COMMIT',nextCursor:null,tasks:[structuredClone(task)],dependencies:[],
    resources:[{id:'machine:1',kind:'MACHINE',label:'Scie',timezone:'Europe/Paris',availability:open?[slot]:[]}]};
}
let saved: { request: unknown; result: unknown; status:string; base_revision:string } | undefined;
let existingEvent = true;
const movements = () => ports.query.mock.calls.filter(([sql]) => /(UPDATE|INSERT INTO) public\.planning_events/.test(sql));
beforeEach(() => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date('2027-03-23T09:00:00Z'));
  vi.resetAllMocks();
  saved=undefined;
  existingEvent=true;
  ports.confirm.mockResolvedValue({...request,targetDay:'2027-03-26',count:1});
  ports.snapshot.mockImplementation(async()=>snapshot());
  ports.bookings.mockResolvedValue([]);
  ports.query.mockImplementation(async (sql:string,args:unknown[])=>{
    if(sql.includes('INSERT INTO public.planning_simulations')){
      saved={request:JSON.parse(String(args[2])),result:JSON.parse(String(args[3])),status:'PREVIEW',base_revision:'12'};
      return {rows:[{id:'test'}]};
    }
    if(sql.includes('FROM public.planning_central_settings'))return {rows:[{revision:'12',activation:'COMMIT'}]};
    if(sql.includes('FROM public.planning_simulations'))return {rows:saved && args[1]===7?[saved]:[]};
    if(sql.includes('SELECT id FROM public.planning_events'))return {rows:existingEvent?[{id:'old'}]:[]};
    if(sql.includes("SET status='APPLIED'")&&saved)saved.status='APPLIED';
    return {rows:[]};
  });
});
afterEach(()=>vi.useRealTimers());

describe('simulation et application de l’avancement',()=>{
  const future = {start:'2027-03-26T07:00:00.000Z',end:'2027-03-26T16:00:00.000Z'};
  function unplanned() {
    const value = snapshot();
    value.tasks[0].commitment='FORECAST';
    value.tasks[0].committed=null;
    value.resources[0].availability.push(future);
    return value;
  }
  it('reconstruit une seule fois la proposition auto si les durées sont révisées pendant la lecture',async()=>{
    let planReads = 0;
    ports.snapshot.mockImplementation(async (options:{completeOf?:boolean})=>{
      if (options.completeOf) planReads++;
      const value=unplanned();
      if(planReads===1) value.revision='11';
      if(planReads>1) value.tasks[0].version='v2';
      return value;
    });
    const preview=await createOfAutoSimulation(56,slot.start,true,audit,'initial-simulation');
    expect(preview.revision).toBe('12');
    expect(planReads).toBe(2);
    expect(preview.intent.changes).toEqual([{taskId:task.id,expectedVersion:'v2',earliestStart:slot.start,autoAssign:true}]);
    expect(ports.query.mock.calls.filter(([sql])=>sql.includes('INSERT INTO public.planning_simulations'))).toHaveLength(1);
    expect(movements()).toHaveLength(0);
  });
  it('demande au planificateur de recalculer lorsque la nouvelle lecture est aussi périmée',async()=>{
    ports.snapshot.mockImplementation(async()=>({...unplanned(),revision:'11'}));
    await expect(createOfAutoSimulation(56,slot.start,true,audit,'busy-simulation'))
      .rejects.toMatchObject({status:409,code:'PLANNING_SIMULATION_OBSOLETE'});
    expect(ports.snapshot.mock.calls.filter(([options])=>options.completeOf)).toHaveLength(2);
    expect(saved).toBeUndefined();
    expect(movements()).toHaveLength(0);
  });
  it('ne retente pas une simulation en cas de refus métier',async()=>{
    ports.snapshot.mockImplementation(async()=>snapshot());
    await expect(createOfAutoSimulation(56,slot.start,true,audit,'already-scheduled'))
      .rejects.toMatchObject({status:409,code:'PLANNING_OF_ALREADY_PLACED'});
    expect(ports.snapshot.mock.calls.filter(([options])=>options.completeOf)).toHaveLength(1);
    expect(saved).toBeUndefined();
  });
  it('ne réserve rien en proposant la fin la plus proche et rejoue les choix sur le même moteur',async()=>{
    ports.snapshot.mockImplementation(async()=>unplanned());
    const booking={resourceId:'machine:1',start:'2027-03-26T15:40:00.000Z',end:future.end};
    ports.bookings.mockResolvedValue([booking]);
    const preview=await previewOfAdvance(request,audit,'near-preview');
    const start='2027-03-26T15:10:00.000Z';
    expect(preview).toMatchObject({feasible:true,slots:[{phase:10,after:{start,end:booking.start}}]});
    expect(saved?.request).toMatchObject({preserveCommitted:true,limitToRequestedTasks:true,
      changes:[{taskId:'op:cut',earliestStart:start,autoAssign:false,resourceIds:['machine:1'],expectedVersion:'v1'}]});
    expect(ports.snapshot).toHaveBeenCalledTimes(3);
    expect(ports.bookings).toHaveBeenCalledOnce();
    expect(movements()).toHaveLength(0);
    expect(ports.sync).not.toHaveBeenCalled();
    existingEvent=false;
    await applyCentralSimulation(preview.id,'12',audit,'near-apply');
    expect(ports.snapshot).toHaveBeenCalledTimes(5);
    expect(ports.bookings).toHaveBeenCalledTimes(2);
    expect(movements()).toHaveLength(1);
    expect(movements()[0][0]).toContain('INSERT INTO public.planning_events');
    expect(movements()[0][1].slice(0,3)).toEqual([56,'cut','Découpe']);
    expect(movements()[0][1].slice(3,5)).toEqual([start,booking.start]);
    expect(ports.query.mock.calls.map(args=>args[0]).join(' ')).not.toMatch(/INSERT INTO public\.(ordres_fabrication|stock_)/);
    await expect(applyCentralSimulation(preview.id,'12',audit,'near-again')).rejects.toMatchObject({status:409});
    expect(movements()).toHaveLength(1);
  });
  it('refuse la validation si une réservation concurrente occupe la proposition, même avec une autre date libre', async()=>{
    ports.snapshot.mockImplementation(async()=>unplanned());
    const preview=await previewOfAdvance(request,audit,'near-preview');
    expect(preview.slots[0].after.end).toBe(future.end);
    ports.bookings.mockResolvedValue([{resourceId:'machine:1',start:'2027-03-26T15:59:00.000Z',end:future.end}]);
    await expect(applyCentralSimulation(preview.id,'12',audit,'changed')).rejects.toMatchObject({status:409});
    expect(movements()).toHaveLength(0);
  });
  it('ne change rien avant application explicite, puis réutilise le seul événement de 56',async()=>{
    const preview=await previewOfAdvance(request,audit,'test-preview');
    expect(preview).toMatchObject({feasible:true,ofId:56,slots:[{phase:10,resource:'Scie',after:{start:slot.start}}]});
    expect(movements()).toHaveLength(0);
    expect(ports.sync).not.toHaveBeenCalled();
    await expect(applyCentralSimulation(preview.id,'12',{...audit,user_id:8},'other-user')).rejects.toMatchObject({status:404});
    expect(movements()).toHaveLength(0);
    await applyCentralSimulation(preview.id,'12',audit,'apply-test');
    expect(movements()).toHaveLength(1);
    expect(movements()[0][1].slice(0,2)).toEqual(['old',slot.start]);
    expect(ports.sync).toHaveBeenCalledWith(expect.objectContaining({of_id:56,of_operation_id:'cut'}));
    expect(ports.confirm).toHaveBeenCalledTimes(2);
    expect(ports.query.mock.calls.map(args=>args[0]).join(' ')).not.toMatch(/INSERT INTO public\.(ordres_fabrication|stock_|planning_events)/);
    await expect(applyCentralSimulation(preview.id,'12',audit,'apply-again')).rejects.toMatchObject({status:409});
    expect(movements()).toHaveLength(1);
  });
  it('interdit un aperçu infaisable, y compris au POST direct',async()=>{
    ports.snapshot.mockImplementation(async()=>snapshot(false));
    const preview=await previewOfAdvance(request,audit,'test-preview');
    expect(preview).toMatchObject({feasible:false,slots:[]});
    await expect(applyCentralSimulation(preview.id,'12',audit,'apply-test')).rejects.toMatchObject({code:'PLANNING_SIMULATION_INFEASIBLE'});
    expect(movements()).toHaveLength(0);
  });
  it('recalcule et refuse la perte de capacité ou une cible modifiée entre les deux clics',async()=>{
    const preview=await previewOfAdvance(request,audit,'test-preview');
    ports.confirm.mockResolvedValueOnce({...request,targetDay:'2027-03-25',count:1});
    await expect(applyCentralSimulation(preview.id,'12',audit,'new-date')).rejects.toMatchObject({status:409});
    ports.snapshot.mockImplementation(async()=>snapshot(false));
    await expect(applyCentralSimulation(preview.id,'12',audit,'no-slots')).rejects.toMatchObject({status:409});
    expect(movements()).toHaveLength(0);
  });
});
