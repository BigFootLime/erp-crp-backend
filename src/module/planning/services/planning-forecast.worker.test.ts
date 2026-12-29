import {beforeEach,describe,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({query:vi.fn(),connect:vi.fn(),snapshot:vi.fn(),material:vi.fn(),readiness:vi.fn(),event:vi.fn(),release:vi.fn()}));
vi.mock('../../../config/database',()=>({default:{query:m.query,connect:m.connect}}));
vi.mock('../repository/planning-central.repository',()=>({readCentralSnapshot:m.snapshot,readCentralDependencies:async()=>[{predecessorId:'program:done',successorId:'op:1'}]}));
vi.mock('../../production/repository/of-dossier.repository',()=>({materialWorkflowEnabled:async()=>true}));
vi.mock('../../production/repository/of-material.repository',()=>({readMaterialTx:m.material,readMaterialCoverageTx:m.material,async *readMaterialCoverageByOrderTx(tx:unknown,ids:number[]){for(const id of ids)yield await m.material(tx,id);}}));
vi.mock('../../production/repository/operation-readiness.repository',()=>({readOperationReadinessTx:m.readiness}));
vi.mock('../../production/repository/material-reservation-availability.repository',()=>({readMaterialReservationAvailabilityTx:async()=>new Map([['p',{usable:60,reservations:new Map([['r',60]]),blockers:[]}]])}));
vi.mock('../../../shared/realtime/realtime-outbox.service',()=>({enqueueEntityChanged:m.event}));
import {runPlanningForecastOnce} from './planning-forecast.worker';
const start='2026-09-14T08:00:00.000Z',end='2026-09-14T17:00:00.000Z';
beforeEach(()=>{
  vi.resetAllMocks();vi.useFakeTimers();vi.setSystemTime(new Date('2026-09-08T08:00:00Z'));
  m.connect.mockResolvedValue({query:m.query,release:m.release});
  m.query.mockImplementation(async(sql:string)=>({rows:sql.includes('AS acquired')?[{acquired:true}]:sql.includes('SELECT revision')?[{revision:'2'}]:sql.includes('max(id)')?[{id:'9'}]:sql.includes('AS refresh')?[{refresh:false}]:sql.includes('SELECT t.id FROM')?[{id:'op:1'}]:[],rowCount:1}));
  m.material.mockResolvedValue({ofId:1,version:'v1',previousNeeds:[],needs:[{id:'n',key:'p',operationId:'1',articleId:'a',unit:'PCE',supplyMode:'PURCHASE',destinationId:null,requirements:{ownerClientId:null},
    required:100,consumed:0,reserved:60,receivedBlocked:0,missing:0,purchaseMissing:0,blockers:[],reservations:[{id:'r',status:'ACTIVE',unexpired:true,qty_reserved:60,qty_consumed:0}],selections:[],futureSupplies:[],
    promises:[{id:'p1',statut:'ACCUSE_RECU',assigned:40,received:0,transferred:0,due:'2026-09-14',article_id:'a',unite:'PCE',purchase_unit:'PCE',coefficient:1}]}],customerCalls:[]});
  m.readiness.mockResolvedValue({operations:[{id:'1',blockers:[]}]});
  m.snapshot.mockResolvedValue({revision:'2',nextCursor:null,dependencies:[],resources:[{id:'m',label:'Machine',kind:'MACHINE',timezone:'UTC',availability:[{start,end}]}],tasks:[{id:'op:1',ofId:1,operationId:'1',source:'OPERATION',readiness:'READY',quantity:100,good:0,scrap:0,rework:0,released:0,commitment:'COMMITTED',committed:{start:'2026-09-08T08:00:00Z',end:'2026-09-08T09:00:00Z'},resourceIds:['m'],eligibleResourceIds:['m'],blockers:[],estimate:{remainingMinutes:60},locked:false,createdAt:'2026-09-01',priority:1}]});
});
describe('durable planning projection',()=>{
  it('discards an obsolete result without acknowledging queued work',async()=>{
    const original=m.query.getMockImplementation()!;
    m.query.mockImplementation(async(sql:string,...args:unknown[])=>sql.includes('FOR UPDATE')?{rows:[{revision:'3'}],rowCount:1}:original(sql,...args));
    await expect(runPlanningForecastOnce()).resolves.toBe(false);
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');
    expect(m.query.mock.calls.some(([sql])=>sql.includes('SET forecast_start=')||sql.includes('SET processed_at='))).toBe(false);
    expect(m.event).not.toHaveBeenCalled();vi.useRealTimers();
  });
  it('projects after material arrival and preserves the original commitment',async()=>{
    await expect(runPlanningForecastOnce()).resolves.toBe(true);
    const update=m.query.mock.calls.find(([sql])=>sql.includes('SET forecast_start='));
    expect(JSON.parse(update?.[1][0])).toEqual([{id:'op:1',start,end:'2026-09-14T09:12:00.000Z',resources:['m'],issues:[]}]);
    expect(m.snapshot.mock.results[0]).toBeDefined();
    expect(m.snapshot.mock.calls[0][0].includeTaskIds).toContain('program:done');
    expect(m.query.mock.calls.some(([sql])=>/UPDATE public.planning_events|SET committed_|SET.*machine_id/.test(sql))).toBe(false);
    expect(m.query).toHaveBeenCalledWith('COMMIT');expect(m.event).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
  it('keeps the durable work pending after a failed projection transaction',async()=>{
    const original=m.query.getMockImplementation()!;
    m.query.mockImplementation(async(sql:string,...args:unknown[])=>{if(sql.includes('SET forecast_start='))throw new Error('write failed');return original(sql,...args);});
    await expect(runPlanningForecastOnce()).rejects.toThrow('write failed');
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');expect(m.query).not.toHaveBeenCalledWith('COMMIT');
    expect(m.query.mock.calls.some(([sql])=>sql.includes('SET processed_at='))).toBe(false);
    expect(m.query).toHaveBeenCalledWith('UPDATE public.planning_forecast_state SET last_error=$1 WHERE singleton',['FORECAST_RECALCULATION_FAILED']);vi.useRealTimers();
  });
  it('requires an explicit planning assumption when only the draft purchase exists',async()=>{
    const material=await m.material();material.needs[0].promises[0].statut='BROUILLON';
    await runPlanningForecastOnce();
    const update=m.query.mock.calls.find(([sql])=>sql.includes('SET forecast_start='));
    const projection=JSON.parse(update?.[1][0])[0];
    expect(projection).toMatchObject({id:'op:1',start:null,end:null});
    expect(projection.issues.join(' ')).toContain('Matière restante');
    expect(m.query.mock.calls.some(([sql])=>/UPDATE public.planning_events|SET committed_/.test(sql))).toBe(false);
    vi.useRealTimers();
  });
  it('keeps the explicit draft assumption without writing a commitment',async()=>{
    const material=await m.material();material.needs[0].promises[0].statut='BROUILLON';
    const snapshot=await m.snapshot();snapshot.tasks[0].earliestStart=start;snapshot.tasks[0].procurementWarnings=['Prévision achat à confirmer.'];
    await runPlanningForecastOnce();
    const update=m.query.mock.calls.find(([sql])=>sql.includes('SET forecast_start='));
    expect(JSON.parse(update?.[1][0])[0],update?.[1][0]).toMatchObject({start,end:'2026-09-14T09:12:00.000Z'});
    expect(m.query.mock.calls.some(([sql])=>/UPDATE public.planning_events|SET committed_/.test(sql))).toBe(false);
    vi.useRealTimers();
  });
  it('proposes the qualified machine finishing earliest without assigning the operation',async()=>{
    const snapshot=await m.snapshot();
    snapshot.tasks[0].committed=null;snapshot.tasks[0].commitment='FORECAST';
    snapshot.tasks[0].eligibleResourceIds=['m','alternative'];
    snapshot.tasks[0].resourceEstimates={alternative:{remainingMinutes:30}};
    snapshot.resources.push({...snapshot.resources[0],id:'alternative'});
    await runPlanningForecastOnce();
    const update=m.query.mock.calls.find(([sql])=>sql.includes('SET forecast_start='));
    expect(JSON.parse(update?.[1][0])[0]).toMatchObject({start,end:'2026-09-14T08:36:00.000Z',resources:['alternative']});
    expect(snapshot.tasks[0].resourceIds).toEqual(['m']);
    expect(snapshot.tasks[0].committed).toBeNull();
    expect(m.query.mock.calls.some(([sql])=>/UPDATE public.planning_events|SET committed_|SET.*machine_id/.test(sql))).toBe(false);
    vi.useRealTimers();
  });
  it('does not project an operation whose dossier is not ready',async()=>{
    const snapshot=await m.snapshot();
    snapshot.tasks[0].readiness='INCOMPLETE';
    await runPlanningForecastOnce();
    const update=m.query.mock.calls.find(([sql])=>sql.includes('SET forecast_start='));
    const projection=JSON.parse(update?.[1][0])[0];
    expect(projection).toMatchObject({id:'op:1',start:null,end:null});
    expect(projection.issues.join(' ')).toContain('Terminez et validez la préparation');
    expect(m.query.mock.calls.some(([sql])=>/UPDATE public.planning_events|SET committed_|SET.*machine_id/.test(sql))).toBe(false);
    vi.useRealTimers();
  });
});
