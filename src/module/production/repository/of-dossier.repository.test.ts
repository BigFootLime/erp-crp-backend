import {describe,expect,it,vi} from 'vitest';
const connect=vi.hoisted(()=>vi.fn());
vi.mock('../../../config/database',()=>({default:{connect}}));
vi.mock('../../../shared/realtime/realtime-outbox-transaction',()=>({withRealtimeOutboxTransaction:(tx:unknown,run:(tx:unknown)=>unknown)=>run(tx)}));
vi.mock('./production-preparation.repository',()=>({evaluateOfPreparation:vi.fn(async()=>({warnings:[]})),preparationAudit:vi.fn()}));
import {evaluateOfPreparation} from './production-preparation.repository';
import type {AuditContext} from './production.repository';
import {readOfDossierTx,readReviewDossierTx,repoCompleteOfDossier,completePreparedDossierTx,type DossierDb} from './of-dossier.repository';
import {dossierSourceHash,type DossierOperation} from '../domain/of-dossier';

const operation:DossierOperation={id:'ce6c2b45-bae0-4a47-9ae8-9c04f1eae7c9',phase:10,label:'Débit',status:'TODO',planned:false,setup:.1,unit:.01,base:1,coefficient:1,start:null,end:null,resource:null};
function fixture(input:{target?:string|null;internalDue?:string|null;customerDue?:string|null;installed?:boolean;error?:Error}={}) {
  const row={id:95,status:'BROUILLON',technical_readiness:'VALIDATED',technical_snapshot_sha256:'a'.repeat(64),piece_technique_version_id:'617c4223-0b6e-47e0-8ef5-620759e180de',quantite_lancee:20,updated_at:'2026-10-10T10:00:00Z',numero:'OF-TARGET-TEST',customer_due:input.customerDue??null,internal_due:input.internalDue??null,date_lancement_reelle:null,date_fin_reelle:null,preparation_rules_version:2};
  const sourceHash=dossierSourceHash({technicalHash:row.technical_snapshot_sha256,revision:row.piece_technique_version_id,quantity:20,operations:[operation]});
  const validation={id:'ac1ce828-dc96-4c86-a6fb-8c5ab3fe5355',source_hash:sourceHash,decided_at:'2026-10-10T10:01:00Z',decided_by:1,invalidated_at:null,invalidation_reason:null};
  const query=vi.fn(async(sql:string,values?:unknown[])=>{
    if(sql.includes('SELECT o.id::bigint::int'))return {rows:[row]};
    if(sql.includes('SELECT p.id::text,p.phase'))return {rows:[operation]};
    if(sql.includes('FROM public.of_dossier_validations'))return {rows:[validation]};
    if(sql.includes('SELECT CASE WHEN count(*)'))return {rows:[{end:'2026-10-20T16:00:00Z',issues:[]}]};
    if(sql.includes("to_regclass('public.client_contract_replenishment_roots')"))return {rows:[{installed:input.installed??true}]};
    if(sql.startsWith('WITH requested AS')){
      expect(values).toEqual([[95]]);
      if(input.error)throw input.error;
      return {rows:input.target?[{of_id:'95',target_date:input.target}]:[]};
    }
    if(sql.includes('FROM public.planning_forecast_state'))return {rows:[{status:'READY',calculatedAt:'2026-10-10T10:02:00Z',sourceRevision:'1',issueCount:0,error:null}]};
    throw Error('Unexpected dossier SQL');
  });
  return {tx:{query} as unknown as DossierDb,query,sourceHash};
}
describe('OF dossier preserves anticipated original objectives',()=>{
  it('shows the overdue contract target without changing customer AR, COMPLETE or source hash',async()=>{
    const f=fixture({target:'2026-09-30'}),out=await readOfDossierTx(f.tx,95);
    expect(out.dates).toMatchObject({customerDue:null,internalDue:'2026-09-30',forecastEnd:'2026-10-20T16:00:00Z',actualStart:null,actualEnd:null});
    expect(out.status).toBe('COMPLETE');expect(out.sourceHash).toBe(f.sourceHash);
    expect(f.query.mock.calls.some(([sql])=>/\b(INSERT|UPDATE|DELETE)\b/.test(sql))).toBe(false);
  });
  it.each([['2026-09-15','2026-09-15'],['2026-10-31','2026-09-30']])('keeps the earliest explicit internal objective (%s)',async(internalDue,expected)=>{
    const f=fixture({target:'2026-09-30',internalDue,customerDue:'2026-11-10'}),out=await readOfDossierTx(f.tx,95);
    expect(out.dates.internalDue).toBe(expected);expect(out.dates.customerDue).toBe('2026-11-10');
  });
  it('keeps ordinary firm/internal dossiers unchanged when no target is owned',async()=>{
    const f=fixture({internalDue:'2026-10-30',customerDue:'2026-11-02'}),out=await readOfDossierTx(f.tx,95);
    expect(out.dates).toMatchObject({internalDue:'2026-10-30',customerDue:'2026-11-02'});
    expect(out.status).toBe('COMPLETE');expect(out.sourceHash).toBe(f.sourceHash);
  });
  it('keeps a pre-migration dossier readable without querying absent roots',async()=>{
    const f=fixture({installed:false}),out=await readOfDossierTx(f.tx,95);
    expect(out.dates.internalDue).toBeNull();expect(f.query.mock.calls.some(([sql])=>sql.startsWith('WITH requested AS'))).toBe(false);
  });
  it('propagates a target read failure instead of reporting an invented empty objective',async()=>{
    const error=new Error('Target snapshot unavailable'),f=fixture({target:'2026-09-30',error});
    await expect(readOfDossierTx(f.tx,95)).rejects.toBe(error);
  });
});

const audit={user_id:7} as AuditContext;
function reopened() {
  const f=fixture(),reason="Document technique de l’OF ajouté (PL-75, version 1). Revalidez le dossier.";
  const files=[{id:"plan",version_id:"publication",sha256:"a".repeat(64),role:"PLAN_CLIENT"}];
  const saved:{validation?:Record<string,unknown>;replay?:Record<string,unknown>;evidence?:Record<string,unknown>}={};
  const query=vi.fn(async(sql:string,params:unknown[]=[])=>{
    if(sql.includes("FROM public.ged_document_links"))return {rows:[...files]};
    if(sql.includes("FROM public.app_feature_flags"))return {rows:[{enabled:true}]};
    if(sql.startsWith("SELECT * FROM public.of_material_commands"))return {rows:saved.replay?[saved.replay]:[]};
    if(sql.includes("FOR UPDATE")||sql.includes("pg_advisory_xact_lock")||sql.includes("UPDATE public.of_dossier_validations"))return {rows:[]};
    if(sql.includes("INSERT INTO public.of_dossier_validations")){
      saved.validation={id:"new-visa",source_hash:f.sourceHash,invalidated_at:null,invalidation_reason:null};
      saved.evidence=JSON.parse(String(params[2]));return {rows:[]};
    }
    if(sql.includes("INSERT INTO public.of_material_commands")){
      saved.replay={of_id:params[2],actor_id:params[1],command_type:"COMPLETE",payload_hash:params[3],response:JSON.parse(String(params[4]))};
      return {rows:[]};
    }
    if(sql.includes("FROM public.of_dossier_validations"))return {rows:[saved.validation??
      {id:"old-visa",source_hash:f.sourceHash,invalidated_at:"2026-10-10T11:00:00Z",invalidation_reason:reason}]};
    return f.query(sql,params);
  });
  const tx={query} as unknown as DossierDb;
  connect.mockResolvedValue(tx);
  vi.mocked(evaluateOfPreparation).mockResolvedValue({ready:true,of:{version_id:"pt-version"},source_hash:"prep",rules_version:2,warnings:[]} as unknown as Awaited<ReturnType<typeof evaluateOfPreparation>>);
  return {tx,query,files,saved};
}
describe("lecture de la GED et visa d’un dossier rouvert",()=>{
  it("refuse un jeton antérieur à un second ajout, y compris si le dossier était déjà ouvert",async()=>{
    const f=reopened();
    const before=await readReviewDossierTx(f.tx,95);
    f.files.push({id:"programme",version_id:"programme-2",sha256:"f".repeat(64),role:"PROGRAMME_CN"});
    const after=await readReviewDossierTx(f.tx,95);
    expect(before.status).toBe("REVALIDATION_REQUIRED");expect(after.version).not.toBe(before.version);
    expect(after.sourceHash).toBe(before.sourceHash);expect(after.operations).toEqual(before.operations);
    await expect(repoCompleteOfDossier(95,{expectedVersion:before.version,idempotencyKey:"key"},audit)).rejects.toMatchObject({code:"DOSSIER_CHANGED"});
    expect(f.saved).toEqual({});
  });
  it("vise les références exactes puis renvoie la réponse antérieure en cas de rejeu",async()=>{
    const f=reopened(),read=await readReviewDossierTx(f.tx,95);
    const body={expectedVersion:read.version,idempotencyKey:"key"};
    const complete=await repoCompleteOfDossier(95,body,audit);
    expect(complete).toMatchObject({status:"COMPLETE",ofDocuments:f.files,sourceHash:read.sourceHash});
    expect(f.saved.evidence).toMatchObject({ofDocuments:f.files,ofDocumentRevision:"pt-version"});
    f.files.length=0;
    expect(await repoCompleteOfDossier(95,body,audit)).toMatchObject({status:"COMPLETE",ofDocuments:[{id:"plan"}]});
    expect(f.query.mock.calls.filter(([sql])=>sql.includes("INSERT INTO public.of_dossier_validations"))).toHaveLength(1);
    expect(f.query.mock.calls.map(([sql])=>sql).join("\n")).not.toMatch(/(?:INSERT INTO|UPDATE|DELETE FROM) public\.(?:ordres_fabrication|of_operations|planning|piece|stock)/);
  });
  it("ne revalide pas implicitement en réexécutant la validation technique initiale",async()=>{
    const f=reopened();
    await expect(completePreparedDossierTx(f.tx,95,audit)).rejects.toMatchObject({code:"DOSSIER_CHANGED"});
    expect(f.saved).toEqual({});
  });
});