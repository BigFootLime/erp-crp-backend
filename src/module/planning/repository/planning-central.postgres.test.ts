import { repoCreatePoste, repoUpdatePoste } from "../../production/repository/production.repository";
import { readWorkstationSetup } from "../../production/repository/workstation-defaults.repository";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import pool from "../../../config/database";
import { repoGetPlanningIntelligenceSnapshot } from "./planning-intelligence.repository";
import { readCentralResources, readCentralSnapshot } from "./planning-central.repository";
import { createOfAutoSimulation, applyCentralSimulation, createCentralSimulation, createCuttingSurplusSimulation, unplanCentral } from "../services/planning-central.service";
import { readOfCuttingSurplus } from "./cutting-surplus.repository";
import {readMaterialTx, readMaterialCoverageByOrderTx, readMaterialCoverageTx} from '../../production/repository/of-material.repository';
import type { AuditContext } from "./planning.repository";
const databaseUrl=new URL(process.env.DATABASE_URL || "http://invalid");
const managed=process.env.CERP_E2E_MANAGED_STACK==="1" && databaseUrl.hostname==="127.0.0.1" && databaseUrl.port==="55432" && databaseUrl.pathname==="/cerp_test" && databaseUrl.username==="cerp_e2e";
const localCoverage=process.env.CERP_PLANNING_COVERAGE_PG==='1'&&process.env.DATABASE_URL==='postgresql://cerp_e2e@127.0.0.1:5197/cerp_test';
const localCutting=process.env.CERP_CUTTING_SURPLUS_PG==='1' &&
  databaseUrl.hostname==='127.0.0.1' && databaseUrl.pathname==='/cerp_test' &&
  !!process.env.CERP_CUTTING_SURPLUS_PG_DATA;
const isolated=process.env.CERP_E2E_ISOLATED==="1" && (managed || localCoverage || localCutting || process.env.DATABASE_URL==="postgresql://cerp_e2e@127.0.0.1:55636/cerp_test");
const from="2026-09-07T06:00:00.000Z",to="2026-09-14T18:00:00.000Z";
describe.skipIf(!isolated)("Planning central — PostgreSQL réel isolé",()=>{
  let actor:number, previousActivation:string;
  const audit=():AuditContext=>({user_id:actor,role:"Responsable Programmation",ip:null,user_agent:null,device_type:null,os:null,browser:null,path:"/planning/v2",page_key:"planning",client_session_id:null});
  beforeAll(async()=>{
    if(localCutting) expect((await pool.query('SHOW data_directory')).rows[0].data_directory)
      .toBe(process.env.CERP_CUTTING_SURPLUS_PG_DATA);
    else if(localCoverage)expect((await pool.query('SHOW data_directory')).rows[0].data_directory).toBe('/tmp/cerp-planning-963-pg');
    else if(managed) expect((await pool.query("SELECT current_database() AS db,current_user AS role")).rows[0]).toEqual({db:"cerp_test",role:"cerp_e2e"});
    else expect((await pool.query("SHOW data_directory")).rows[0].data_directory).toBe("/tmp/cerp-planning-20260906-pg/data");
    actor=Number((await pool.query("SELECT id FROM public.users WHERE username='E2E_PLANNER'")).rows[0].id);
    previousActivation=(await pool.query("SELECT activation FROM public.planning_central_settings WHERE singleton")).rows[0].activation;
    await pool.query("UPDATE public.planning_central_settings SET activation='COMMIT'");
  });
  afterAll(async()=>{ if(previousActivation) await pool.query("UPDATE public.planning_central_settings SET activation=$1 WHERE singleton",[previousActivation]); await pool.end(); });
  async function fixture() {
    const suffix=randomUUID().slice(0,8),piece=randomUUID(),version=randomUUID(),task=randomUUID(),calendar=randomUUID();
    const user=Number((await pool.query(`INSERT INTO public.users(username,password,email,role,status)
      VALUES($1,'DISABLED_TEST_CREDENTIAL',$2,'Responsable Programmation','Active') RETURNING id`,["PLANNING-"+suffix,suffix+"@example.invalid"])).rows[0].id);
    await pool.query(`INSERT INTO public.user_role_assignments(user_id,role_key,assigned_by)
      SELECT u.id,r.role_key,$2 FROM public.users u JOIN public.app_roles r ON r.role_key=u.role::text AND r.is_active
      WHERE u.id=$1 ON CONFLICT DO NOTHING`,[user,actor]);
    await pool.query(`INSERT INTO public.pieces_techniques(id,client_id,name_piece,code_piece,designation,statut,en_fabrication,root_piece_technique_id,version_number,piece_critique)
      VALUES($1,'901',$2,$2,'Pièce synthétique planning','ACTIVE',true,$1,1,false)`,[piece,"P717-"+suffix]);
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,version_interne,code_metier,code_metier_normalise,document_requirements_policy)
      VALUES($1,$2,'C',$3,'BROUILLON',true,1,$3,$3,'NONE')`,[version,piece,"P717-"+suffix]);
    await pool.query(`INSERT INTO public.programmation_calendars(id,code,label,timezone,working_days,day_start,day_end)
      VALUES($1,$2,'Calendrier synthétique','Europe/Paris',ARRAY[1,2,3,4,5],'08:00','16:00')`,[calendar,"P717-"+suffix]);
    await pool.query("INSERT INTO public.planning_resource_calendars(resource_id,user_id,calendar_id) VALUES($1,$2,$3)",["person:"+user,user,calendar]);
    await pool.query(`INSERT INTO public.piece_version_programming_tasks(id,piece_technique_version_id,assignee_id,estimated_hours,updated_by)
      VALUES($1,$2,$3,2,$3)`,[task,version,user]);
    return {task:"version-program:"+task,user,calendar,piece,version};
  }
  async function operationFixture(purchase?:{sourceRef:string;article:string;supplier:string},
    identity?: { planReference:string; index:string; designation:string }, chain = false, polishing = false) {
    const f=await fixture(),machine=randomUUID(),revision=randomUUID();
    const operations=Array.from({length:chain?3:2},()=>randomUUID());
    const snapshot=JSON.stringify({operations:operations.map((_,index)=>({phase:(index+1)*10,...(index===0 && polishing ? {type_operation:'POLISSAGE'} : {machine_family_code:'F'})})),
      ...(identity ? { version: { plan_reference:identity.planReference, indice_externe:identity.index },
        piece:{ designation:identity.designation } } : {}),
      ...(purchase?{preparation_evidence:{purchases:[{id:purchase.sourceRef,article_id:purchase.article,type_achat:'MATIERE',quantite:10,unite_prix:'u',fournisseur_id:purchase.supplier}]}}:{})}),sha=createHash("sha256").update(snapshot).digest("hex");
    const tx=await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
        VALUES($1,$2,'Machine planning synthétique','MILLING','ACTIVE',true,'F',$3,$3)`,[machine,"P717-M-"+machine.slice(0,8),actor]);
      await tx.query("INSERT INTO public.planning_resource_calendars(resource_id,machine_id,calendar_id) VALUES($1,$2,$3)",["machine:"+machine,machine,f.calendar]);
      const of=Number((await tx.query(`INSERT INTO public.ordres_fabrication(numero,piece_technique_id,piece_technique_version_id,quantite_lancee,statut,technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,technical_readiness,created_by)
        VALUES($1,$2,$3,10,'BROUILLON',$4,$5,now(),'VALIDATED',$6) RETURNING id`,["P717-OF-"+machine.slice(0,8),f.piece,f.version,snapshot,sha,actor])).rows[0].id);
      await tx.query("INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2,$3,$4,$5)",[of,f.version,snapshot,sha,actor]);
      await tx.query("INSERT INTO public.of_revisions(id,of_id,revision_rank,revision_code,snapshot,snapshot_sha256,author_user_id,statut) VALUES($1,$2,0,'R00',$3,$4,$5,'ACTIVE')",[revision,of,snapshot,sha,actor]);
      for(let i=0;i<operations.length;i++) await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,machine_id,machine_family_code,tp,tf_unit,qte,coef)
        VALUES($1,$2,$3,$4,$5,$6,$8,1,$7,1,1)`,[operations[i],of,revision,(i+1)*10,"Opération synthétique "+i,i===0&&polishing?null:machine,i===2?0.05:0.1,i===0&&polishing?null:"F"]);
      for (let i=1;i<operations.length;i++) await tx.query(
        "INSERT INTO public.planning_operation_dependencies(predecessor_id,successor_id) VALUES($1,$2)",
        [operations[i-1],operations[i]].map(id=>"op:"+id));
      await tx.query("COMMIT");
      return {of,operations,machine,calendar:f.calendar,piece:f.piece,version:f.version,snapshotHash:sha};
    } catch(error) {await tx.query("ROLLBACK");throw error;} finally {tx.release();}
  }

  it("crée le poste et son type ensemble puis planifie la bonne phase sans déplacer un OF affecté", async()=>{
    const f=await operationFixture(undefined,undefined,false,true);
    const config=await readWorkstationSetup();
    const before=config.postes.POLISSAGE;
    const context={...audit(),path:"/production/postes",page_key:"postes",client_session_id:null};
    const code="POST-"+randomUUID().slice(0,8);
    const assignment={type:"POLISSAGE" as const,expected_poste_id:before,expected_updated_at:config.expected_updated_at};
    const body={code,label:"Polissage synthétique",is_active:true,currency:"EUR",workstation_assignment:assignment};
    const created=await repoCreatePoste({body,audit:context});
    const result=await readWorkstationSetup();
    expect(result.postes.POLISSAGE).toBe(created.id);
    expect(result.defaults).toEqual({...config.defaults,postes:{...config.defaults.postes,POLISSAGE:created.id}});
    // A competing edit must not leave an unlinked, duplicate or inactive poste.
    await expect(repoCreatePoste({body:{...body,code:code+"-stale"},audit:context})).rejects.toMatchObject({code:"WORKSTATION_CONFIGURATION_CHANGED"});
    const next={...assignment,expected_poste_id:created.id,expected_updated_at:result.expected_updated_at};
    await expect(repoCreatePoste({body:{...body,code:code+"-off",workstation_assignment:next,is_active:false},audit:context})).rejects.toMatchObject({code:"WORKSTATION_INVALID"});
    await expect(repoCreatePoste({body:{...body,code:code+"-m",workstation_assignment:next,machine_id:f.machine},audit:context})).rejects.toMatchObject({code:"WORKSTATION_INVALID"});
    expect((await pool.query("SELECT code FROM postes WHERE code LIKE $1",[code+"%"])).rows).toEqual([{code}]);
    const now=await readCentralSnapshot({from,to,of_id:f.of,limit:30});
    expect(now.tasks.find(t=>t.id==="op:"+f.operations[0])).toMatchObject({resourceIds:["poste:"+created.id],eligibleResourceIds:["poste:"+created.id]});
    expect(now.tasks.find(t=>t.id==="op:"+f.operations[1])?.resourceIds).toEqual(["machine:"+f.machine]);
    await pool.query("INSERT INTO public.planning_resource_calendars(resource_id,poste_id,calendar_id) VALUES($1,$2,$3)",["poste:"+created.id,created.id,f.calendar]);
    const preview=await createOfAutoSimulation(f.of,from,true,audit(),randomUUID());
    expect(preview.result.feasible,JSON.stringify(preview.result.conflicts)).toBe(true);
    await applyCentralSimulation(preview.id,preview.revision,audit(),randomUUID());
    const verify=async()=>{
      const rows=(await pool.query("SELECT poste_id::text FROM public.planning_events WHERE of_operation_id=$1 AND archived_at IS NULL",[f.operations[0]])).rows;
      expect(rows).toEqual([{poste_id:created.id}]);
      expect((await pool.query("SELECT poste_id::text,machine_id FROM of_operations WHERE id=$1",[f.operations[0]])).rows)
        .toEqual([{poste_id:created.id,machine_id:null}]);
    };
    await verify();
    const alternate=await repoCreatePoste({body:{code:code+"-B",label:"Autre poste",currency:"EUR",is_active:true},audit:context});
    await repoUpdatePoste({id:alternate.id,patch:{workstation_assignment:next},audit:context});
    expect((await readWorkstationSetup()).postes.POLISSAGE).toBe(alternate.id);
    await verify();
    const after=await readCentralSnapshot({from,to,of_id:f.of,limit:30});
    expect(after.tasks.find(t=>t.id==="op:"+f.operations[0])?.resourceIds).toEqual(["poste:"+created.id]);
  });

  it.each([
    { blanks: 3, cumulative: 3, duration: 144, moved: false },
    { blanks: 6, cumulative: 6, duration: 156, moved: true },
  ])('examine $blanks bruts supplémentaires, puis actualise la capacité sur décision', async ({ blanks, cumulative, duration, moved }) => {
    const f = await operationFixture(undefined, undefined, true);
    const [cut, next, final] = f.operations;
    const key = randomUUID(), declaration = randomUUID(), debit = randomUUID(), event = randomUUID(), finalEvent = randomUUID();
    const sqlDate = (offset: number) => new Date(Date.now() + offset).toISOString();
    // Start at 08:00 Paris time on the next working day. The physical machine
    // pauses from 10:00 to 10:15 and from noon to 13:30, also in winter.
    const tomorrow = (await pool.query<{start:Date}>(`
      SELECT ((now() AT TIME ZONE 'Europe/Paris')::date + d + time '08:00') AT TIME ZONE 'Europe/Paris' AS start
      FROM generate_series(1,3) d WHERE extract(isodow FROM (now() AT TIME ZONE 'Europe/Paris')::date+d)<6
      ORDER BY d LIMIT 1`)).rows[0].start;
    const slotStart = tomorrow.toISOString();
    const originalEnd = new Date(tomorrow.getTime() + (144 + 15) * 60_000).toISOString();
    const originalFinalEnd = new Date(tomorrow.getTime() + (144 + 15 + 108 + 90) * 60_000).toISOString();
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await tx.query("INSERT INTO public.of_release_decisions(of_id,decision,override,evidence,decided_by) VALUES($1,'RELEASED',false,'{}',$2)", [f.of, actor]);
      // The historical frozen order already has a signed release. Newer dossier gates are covered by the workshop recipe.
      await tx.query("UPDATE public.ordres_fabrication SET statut='EN_COURS',technical_readiness='VALIDATED',preparation_rules_version=NULL WHERE id=$1", [f.of]);
      await tx.query("UPDATE public.of_operations SET status='DONE',started_at=$2,ended_at=$3 WHERE id=$1", [cut, sqlDate(-120_000), sqlDate(-60_000)]);
      await tx.query(`
        INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by)
        VALUES($1,'OF_OPERATION','PLANNED','NORMAL',$2,$3,'Usinage après découpe',$4,$5,$6,$7,$7)`,
      [event, f.of, next, slotStart, originalEnd, f.machine, actor]);
      await tx.query(`
        INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by)
        VALUES($1,'OF_OPERATION','PLANNED','NORMAL',$2,$3,'Finition', $4,$5,$6,$7,$7)`,
      [finalEvent, f.of, final, originalEnd, originalFinalEnd, f.machine, actor]);
      await tx.query(`
        INSERT INTO public.production_quantity_declarations(id,of_id,operation_id,qty_good,unite,declared_by)
        VALUES($1,$2,$3,$4,'u',$5)`, [declaration, f.of, cut, 10 + blanks, actor]);
      // The separate cutting integration test posts stock. This fixture signs only
      // the proof consumed by planning so both calendar cases are deterministic.
      await tx.query(`
        INSERT INTO public.of_material_commands(idempotency_key,actor_id,of_id,command_type,payload_hash,response)
        VALUES($1,$2,$3,'DEBIT',$4,$5::jsonb)`, [key, actor, f.of, '1'.repeat(64),
      JSON.stringify({ surplus: { good: blanks, scrap: 0, finishedPieces: cumulative } })]);
      await tx.query(`
        INSERT INTO public.production_material_debits(id,of_id,operation_id,technical_version_id,declaration_id,command_key,source_version,created_by,quantity_kind)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'POTENTIAL')`, [debit, f.of, cut, f.version, declaration, key, '2'.repeat(64), actor]);
      await tx.query('COMMIT');
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
    const currentEnd = async (id = event) => (await pool.query<{ end: Date }>(
      'SELECT end_ts AS "end" FROM public.planning_events WHERE id=$1', [id])).rows[0].end.toISOString();
    const proof = await readOfCuttingSurplus(f.of);
    expect(proof).toMatchObject({ blanks, pieces: cumulative });
    const requestKey = randomUUID();
    const preview = await createCuttingSurplusSimulation(f.of, proof.token, audit(), requestKey);
    expect(preview.result.feasible, JSON.stringify(preview.result.conflicts)).toBe(true);
    expect(preview.result.changes.length).toBe(moved ? 2 : 0);
    expect(await currentEnd()).toBe(originalEnd);
    expect(await currentEnd(finalEvent)).toBe(originalFinalEnd);
    expect((await createCuttingSurplusSimulation(f.of, proof.token, audit(), requestKey)).id).toBe(preview.id);
    await applyCentralSimulation(preview.id, preview.revision, audit(), randomUUID());
    const expectedEnd = new Date(tomorrow.getTime() + (duration + 15) * 60_000).toISOString();
    expect(await currentEnd()).toBe(expectedEnd);
    const finalEnd = new Date(tomorrow.getTime() + (duration + 15 + 108 + 90) * 60_000).toISOString();
    expect(await currentEnd(finalEvent)).toBe(finalEnd);
    expect(preview.projectedCompletion).toBe(finalEnd);
    expect((await readOfCuttingSurplus(f.of)).blanks).toBe(0);
    expect((await pool.query('SELECT quantite_lancee::int AS quantity FROM public.ordres_fabrication WHERE id=$1', [f.of])).rows[0].quantity).toBe(10);
    await expect(createCuttingSurplusSimulation(f.of, proof.token, audit(), randomUUID()))
      .rejects.toMatchObject({ code: 'PLANNING_SIMULATION_OBSOLETE' });
  });

  it("comptabilise les fins réelles sans créneau et exclut celles de la période suivante", async () => {
    const f = await operationFixture();
    await pool.query(`UPDATE public.of_operations SET status='DONE', started_at='2026-09-06T15:00Z',
      ended_at=CASE WHEN id=$1 THEN '2026-09-06T22:00Z'::timestamptz ELSE '2026-09-13T22:00Z'::timestamptz END
      WHERE id IN ($1,$2)`, f.operations.slice(0,2));
    const period = { from: "2026-09-06T22:00Z", to:"2026-09-13T22:00Z", timezone:"Europe/Paris", aged_wip_days:7, machine_id:f.machine };
    const snapshot = await repoGetPlanningIntelligenceSnapshot(period);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.completions?.count).toBe(1);
    expect(new Date(snapshot.completions!.latest!).toISOString()).toBe("2026-09-06T22:00:00.000Z");
    expect((await repoGetPlanningIntelligenceSnapshot({...period,from:period.to,to:"2026-09-14T22:00Z"})).completions?.count).toBe(1);
  });

  it("compare les heures utiles au calendrier machine avec pause et maintenance sans les déduire deux fois", async () => {
    const f = await operationFixture();
    await pool.query(`INSERT INTO public.planning_events(id,kind,status,priority,title,start_ts,end_ts,machine_id,created_by,updated_by)
      VALUES(gen_random_uuid(),'MAINTENANCE','PLANNED','NORMAL','Maintenance de recette','2026-09-08T07:45Z','2026-09-08T08:30Z',$1,$2,$2)`,[f.machine, actor]);
    await pool.query(`INSERT INTO public.planning_events(id,kind,status,priority,title,start_ts,end_ts,machine_id,of_id,of_operation_id,created_by,updated_by)
      VALUES(gen_random_uuid(),'OF_OPERATION','PLANNED','NORMAL','Deux heures utiles','2026-09-07T07:00Z','2026-09-07T09:15Z',$1,$2,$3,$4,$4)`,
      [f.machine, f.of, f.operations[0], actor]);
    const period = { from, to: "2026-09-13T22:00:00Z", timezone: "Europe/Paris", aged_wip_days: 7, machine_id: f.machine };
    const { capacity } = await repoGetPlanningIntelligenceSnapshot(period);
    const resource = (await readCentralResources(pool, "2026-09-06T22:00:00Z", period.to)).find(row => row.id === "machine:" + f.machine)!;
    const available = resource.availability.reduce((sum, span) => sum + (Date.parse(span.end) - Date.parse(span.start)) / 60000, 0);
    expect(available).toBe(5 * 9 * 60 - 30);
    expect.soft(capacity.filter(row => row.planned_event === null)).toMatchObject([
      { calendar_count: 1, week_start: "2026-09-07", available_minutes: available, unavailable_minutes: 30 },
    ]);
    expect.soft(capacity.filter(row => row.planned_event !== null)).toMatchObject([
      { planned_event: { of_id: f.of }, planned_minutes: 120 },
    ]);
    await pool.query("UPDATE public.machines SET is_available=false WHERE id=$1", [f.machine]);
    const disabled = await repoGetPlanningIntelligenceSnapshot(period);
    expect(disabled.capacity.find(row => row.planned_event?.of_id === f.of)).toMatchObject({
      available_minutes: 0, unavailable_minutes: 2700, planned_minutes: 120, blocked_slot: true,
    });
  });

  it("limite l’autoplan d’un OF à ses opérations et à la programmation partagée dont il a besoin", async()=>{
    const a=await operationFixture(), b=await operationFixture(), shared=await fixture(),other=await fixture();
    await pool.query('INSERT INTO public.planning_operation_dependencies(predecessor_id,successor_id) VALUES($1,$2),($1,$3),($4,$3)',[shared.task,'op:'+a.operations[0],'op:'+b.operations[0],other.task]);
    const preview=await createOfAutoSimulation(a.of,from,true,audit(),randomUUID());
    expect(preview.result.feasible,JSON.stringify(preview.result.conflicts)).toBe(true);
    const allowed=[...a.operations.map(id=>'op:'+id),shared.task].sort();
    expect(preview.intent.changes.map(i=>i.taskId).sort()).toEqual(allowed);
    expect(preview.result.changes.map(i=>i.taskId).sort()).toEqual(allowed);
    await applyCentralSimulation(preview.id,preview.revision,audit(),randomUUID());
    expect((await pool.query('SELECT count(*)::int AS n FROM public.planning_events WHERE of_id=$1 AND archived_at IS NULL',[b.of])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT committed_start FROM public.planning_tasks WHERE id=$1',[other.task])).rows[0].committed_start).toBeNull();
  });
  it("préserve le créneau déjà engagé d’un autre OF qui dépend du programme commun",async()=>{
    const a=await operationFixture(), b=await operationFixture(), shared=await fixture();
    await pool.query('INSERT INTO public.planning_operation_dependencies(predecessor_id,successor_id) VALUES($1,$2),($1,$3)',[shared.task,'op:'+a.operations[0],'op:'+b.operations[0]]);
    await pool.query(`INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by)
      VALUES(gen_random_uuid(),'OF_OPERATION','PLANNED','NORMAL',$1,$2,'Créneau confirmé B',$3,$4,$5,$6,$6)`,[b.of,b.operations[0],from,"2026-09-07T08:00:00Z",b.machine,actor]);
    const preview=await createOfAutoSimulation(a.of,from,true,audit(),randomUUID());
    expect(preview.result.feasible).toBe(false);
    expect(preview.result.conflicts).toContainEqual(expect.objectContaining({taskId:'op:'+b.operations[0],code:'LOCKED_DEPENDENCY'}));
    await expect(applyCentralSimulation(preview.id,preview.revision,audit(),randomUUID())).rejects.toMatchObject({code:'PLANNING_SIMULATION_INFEASIBLE'});
    expect((await pool.query('SELECT count(*)::int AS n FROM public.planning_events WHERE of_id=$1',[a.of])).rows[0].n).toBe(0);
  });
  it("demande une nouvelle simulation pour un ancien aperçu d’OF dont le périmètre était ambigu",async()=>{
    const a=await operationFixture();
    const preview=await createOfAutoSimulation(a.of,from,true,audit(),randomUUID());
    await pool.query("UPDATE public.planning_simulations SET request=request-'planningScopeVersion'-'limitToRequestedTasks' WHERE id=$1",[preview.id]);
    await expect(applyCentralSimulation(preview.id,preview.revision,audit(),randomUUID())).rejects.toMatchObject({code:'PLANNING_SIMULATION_OBSOLETE'});
    expect((await pool.query('SELECT count(*)::int AS n FROM public.planning_events WHERE of_id=$1',[a.of])).rows[0].n).toBe(0);
  });

  it("enregistre et déplace seulement la phase posée à la main",async()=>{
    const f=await operationFixture(undefined,undefined,true);
    const taskId="op:"+f.operations[0],resourceIds=["machine:"+f.machine];
    const read=()=>readCentralSnapshot({from,to,of_id:f.of,limit:30});
    const events=async()=>(await pool.query(
      "SELECT of_operation_id::text AS operation, start_ts FROM public.planning_events WHERE of_id=$1 AND archived_at IS NULL",
      [f.of],
    )).rows;
    const manual=async(earliestStart:string,reschedule=false)=>{
      const snap=await read(),task=snap.tasks.find(item=>item.id===taskId)!;
      return createCentralSimulation({revision:snap.revision,from,to,preserveCommitted:true,limitToRequestedTasks:true,
        changes:[{taskId,expectedVersion:task.version,earliestStart,resourceIds,...(reschedule?{rescheduleCommitted:true as const}:{})}]},
        audit(),randomUUID());
    };
    const placed=await manual(from);
    expect(placed.result.feasible,JSON.stringify(placed.result.conflicts)).toBe(true);
    expect(placed.result.changes.map(change=>change.taskId)).toEqual([taskId]);
    await applyCentralSimulation(placed.id,placed.revision,audit(),randomUUID());
    expect((await events()).map(event=>event.operation)).toEqual([f.operations[0]]);
    const moved=await manual("2026-09-08T08:00:00.000Z",true);
    expect(moved.result.feasible,JSON.stringify(moved.result.conflicts)).toBe(true);
    expect(moved.result.changes.map(change=>change.taskId)).toEqual([taskId]);
    await applyCentralSimulation(moved.id,moved.revision,audit(),randomUUID());
    const persisted=await events();
    expect(persisted.map(event=>event.operation)).toEqual([f.operations[0]]);
    expect(persisted[0].start_ts.toISOString()).toBe(moved.result.changes[0].after.start);

    const snapshot=await read(),lastId="op:"+f.operations[2];
    const last=snapshot.tasks.find(task=>task.id===lastId)!;
    const skippedPredecessor=await createCentralSimulation({
      revision:snapshot.revision,from,to,preserveCommitted:true,limitToRequestedTasks:true,
      changes:[{taskId:lastId,expectedVersion:last.version,earliestStart:"2026-09-10T08:00:00.000Z",resourceIds}],
    },audit(),randomUUID());
    expect(skippedPredecessor.result.feasible).toBe(false);
    expect(skippedPredecessor.result.conflicts).toContainEqual(expect.objectContaining({
      code:"PREDECESSOR_UNAVAILABLE",taskId:lastId,relatedTaskId:"op:"+f.operations[1],
    }));
    expect(skippedPredecessor.result.changes).toEqual([]);
    expect(await events()).toEqual(persisted);

    // The automatic route still orders the chosen phases, even when its middle phase has no placement.
    await pool.query("DELETE FROM public.planning_operation_dependencies WHERE predecessor_id=ANY($1)", [f.operations.map(id => "op:" + id)]);
    const partialSnapshot = await read();
    const partial = await createCentralSimulation({
      revision:partialSnapshot.revision,from,to,preserveCommitted:true,limitToRequestedTasks:true,manualPlacement:true,
      changes:[{taskId:lastId,expectedVersion:partialSnapshot.tasks.find(task=>task.id===lastId)!.version,
        earliestStart:"2026-09-10T08:00:00.000Z",resourceIds}],
    },audit(),randomUUID());
    expect(partial.result.feasible,JSON.stringify(partial.result.conflicts)).toBe(true);
    expect(partial.result.changes.map(change=>change.taskId)).toEqual([lastId]);
    await applyCentralSimulation(partial.id,partial.revision,audit(),randomUUID());
    expect((await events()).map(event=>event.operation).sort()).toEqual([f.operations[0],f.operations[2]].sort());
  });

  it("projects frozen plan identity ahead of the linked version and part record",async()=>{
    const readLegacyValidatedSnapshot = async (ofId:number) => {
      await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='VALIDATED',preparation_rules_version=1 WHERE id=$1",[ofId]);
      return readCentralSnapshot({from,to,limit:10,of_id:ofId});
    };
    const identity={planReference:"PLAN-FIGE",index:"B",designation:"Bride figée"};
    const f=await operationFixture(undefined,identity);
    const snapshot=await readLegacyValidatedSnapshot(f.of);
    const tasks=snapshot.tasks.filter(t=>t.source==="OPERATION");
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({planReference:identity.planReference,pieceIndex:identity.index,
      pieceDesignation:identity.designation,revision:f.version});

    const legacy=await operationFixture();
    const linked=await pool.query("SELECT plan_reference FROM public.piece_technique_versions WHERE id=$1",[legacy.version]);
    const legacySnapshot=await readLegacyValidatedSnapshot(legacy.of);
    expect(legacySnapshot.tasks.find(t=>t.source==="OPERATION")).toMatchObject({
      planReference:linked.rows[0].plan_reference,pieceIndex:"C",pieceDesignation:"Pièce synthétique planning",revision:legacy.version,
    });
  });
  it('projects real material ledgers without reusing receipts allocated to an OF outside the page',async()=>{
    const article=randomUUID(),order=randomUUID(),line=randomUUID(),sourceRef=randomUUID(),supplier=(await pool.query("SELECT id FROM public.fournisseurs WHERE code='E2E-FOURN-001'")).rows[0].id;
    const previous=(await pool.query("SELECT enabled FROM public.app_feature_flags WHERE key='PRODUCTION_MATERIAL_WORKFLOW'")).rows[0].enabled;
    await pool.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
    try{
      await pool.query(`INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,article_type,article_category,unite,stock_managed,lot_tracking,created_by,updated_by)
        VALUES($1,$1,$2,'Matière synthétique 963','TEST963',1,1,'VALIDE','PURCHASED','matiere','u',true,true,$3,$3)`,[article,'963-'+article.slice(0,8),actor]);
      const purchase={sourceRef,article,supplier};
      const a=await operationFixture(purchase),b=await operationFixture(purchase),c=await operationFixture(purchase);
      const needs:string[]=[];
      for(const f of [a,b,c]){
        const need=randomUUID();needs.push(need);
        await pool.query(`INSERT INTO public.of_material_needs(id,of_id,source_ref,technical_version_id,technical_hash,operation_id,article_id,designation,required_qty,unit,requirements,specification_reviewed_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,'Bruts synthétiques',100,'u',$8,now())`,[need,f.of,sourceRef,f.version,f.snapshotHash,f.operations[0],article,JSON.stringify({grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualChecks:[]})]);
      }
      await pool.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut,date_promesse) VALUES($1,$2,$3,'ACCUSE_RECU','2026-09-20')",[order,'963-'+order.slice(0,8),supplier]);
      await pool.query("INSERT INTO public.commande_fournisseur_ligne(id,commande_id,article_id,designation,quantite,unite,unite_stock,coef_conversion) VALUES($1,$2,$3,'Bruts',200,'u','u',1)",[line,order,article]);
      const hidden=randomUUID(),visible=randomUUID();
      for(const [id,f,need,qty,offset] of [[hidden,b,needs[1],60,0],[visible,a,needs[0],70,60]] as const){
        await pool.query(`INSERT INTO public.commande_fournisseur_ligne_besoin(id,ligne_id,besoin_type,besoin_ref,besoin_of_id,material_need_id,quantite_couverte,stock_receipt_offset)
          VALUES($1,$2,'OF_MATERIAL',$3,$4,$5,$6,$7)`,[id,line,sourceRef,f.of,need,qty,offset]);
      }
      const receipt=randomUUID();
      await pool.query("INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by) VALUES($1,$2,$3,'OPEN',$4,$4)",[receipt,'963-'+receipt.slice(0,8),supplier,actor]);
      await pool.query(`INSERT INTO public.reception_fournisseur_lignes(reception_id,line_no,article_id,qty_received,unite,stock_unit,stock_conversion_coef,commande_fournisseur_ligne_id,created_by,updated_by)
        VALUES($1,1,$2,40,'u','u',1,$3,$4,$4)`,[receipt,article,line,actor]);
      const snapshot=await readCentralSnapshot({from,to,limit:1,of_id:a.of});
      expect(snapshot.coverageAvailable).toBe(true);expect(snapshot.nextCursor).not.toBeNull();
      expect(snapshot.tasks.every(t=>t.ofId===a.of)).toBe(true);
      const demand=snapshot.demands.find(d=>d.coverage?.sourceRef===sourceRef)!;
      const canonical=(await readMaterialTx(pool,a.of)).needs[0];
      expect(demand.coverage).toMatchObject({expected:canonical.expected,receivedBlocked:canonical.receivedBlocked,reserved:canonical.reserved,missing:canonical.missing,toPrepare:canonical.purchaseMissing});
      expect(demand.coverage).toMatchObject({expected:70,receivedBlocked:0,missing:30});
      const other=(await readMaterialTx(pool,b.of)).needs[0];
      expect(other).toMatchObject({expected:20,receivedBlocked:40});
      const unassigned=await readCentralSnapshot({from,to,limit:1,of_id:c.of});
      expect(unassigned.sources.find(s=>s.id===`purchase-line:${line}:free`)?.quantity).toBe(70);
      expect(unassigned.allocations).toHaveLength(0);
      const reader=await pool.connect();
      try{
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        // Same article and BC line, distinct allocations. Read in reverse order
        // so an accidental association by result index cannot satisfy the check.
        const group = [c.of, b.of, a.of];
        const seen: number[] = [];
        for await (const material of readMaterialCoverageByOrderTx(reader, group)) {
          seen.push(material.ofId);
          const individual = await readMaterialCoverageTx(reader, material.ofId);
          expect(material).toEqual(individual);
          expect(material.version).toBe(individual.version);
          if (material.ofId === a.of) expect(material.needs[0]).toMatchObject({ expected: 70, receivedBlocked: 0 });
          if (material.ofId === b.of) expect(material.needs[0]).toMatchObject({ expected: 20, receivedBlocked: 40 });
        }
        expect(seen).toEqual(group);
        const before=await readCentralSnapshot({from,to,limit:1,of_id:c.of},reader);
        await pool.query(`INSERT INTO public.commande_fournisseur_ligne_besoin(ligne_id,besoin_type,besoin_ref,besoin_of_id,quantite_couverte,stock_receipt_offset)
          VALUES($1,'MANUEL','concurrent-963',$2,20,130)`,[line,b.of]);
        const during=await readCentralSnapshot({from,to,limit:1,of_id:c.of},reader);
        expect(during.sources).toEqual(before.sources);
        await reader.query('COMMIT');
        expect((await readCentralSnapshot({from,to,limit:1,of_id:c.of})).sources.find(s=>s.id===`purchase-line:${line}:free`)?.quantity).toBe(50);
      }catch(error){await reader.query('ROLLBACK');throw error;}finally{reader.release();}
      await pool.query("UPDATE public.receptions_fournisseurs SET status='CANCELLED' WHERE id=$1",[receipt]);
      expect((await readMaterialTx(pool,b.of)).needs[0]).toMatchObject({expected:60,receivedBlocked:0});
      expect((await readCentralSnapshot({from,to,limit:1,of_id:b.of})).demands[0].coverage).toMatchObject({expected:60,receivedBlocked:0});
      await pool.query("UPDATE public.commande_fournisseur_ligne SET date_promesse='2026-09-23' WHERE id=$1",[line]);
      expect((await readCentralSnapshot({from,to,limit:1,of_id:a.of})).sources.find(s=>s.scope==='ASSIGNED')?.availableAt).toBe('2026-09-23');
      await pool.query('UPDATE public.commande_fournisseur_ligne_besoin SET annule=true WHERE id=$1',[visible]);
      expect((await readCentralSnapshot({from,to,limit:1,of_id:a.of})).demands[0].coverage).toMatchObject({expected:0,missing:100});
      expect((await pool.query("SELECT count(*)::int AS n FROM public.planning_recalculation_jobs WHERE processed_at IS NULL AND entity_table='commande_fournisseur_ligne'")).rows[0].n).toBeGreaterThan(0);
    }finally{await pool.query("UPDATE public.app_feature_flags SET enabled=$1 WHERE key='PRODUCTION_MATERIAL_WORKFLOW'",[previous]);}
  });
  async function intent(taskId:string) {
    const snapshot=await readCentralSnapshot({from,to,limit:1000});
    const task=snapshot.tasks.find(t=>t.id===taskId)!;
    expect(task).toBeDefined();
    return {revision:snapshot.revision,from,to,changes:[{taskId,expectedVersion:task.version,earliestStart:from}]};
  }
  async function plannedFixture() {
    const f=await operationFixture(), proposal=await createCentralSimulation(await intent("op:"+f.operations[0]),audit(),randomUUID());
    await applyCentralSimulation(proposal.id,proposal.revision,audit(),randomUUID());
    const snapshot=await readCentralSnapshot({from,to,limit:1000});
    return {f,input:{from,to,revision:snapshot.revision,tasks:f.operations.map(id=>({id:"op:"+id,expectedVersion:snapshot.tasks.find(t=>t.id==="op:"+id)!.version}))}};
  }
  it("retire les créneaux ensemble sans supprimer les OF, opérations ou quantités, et rejoue une seule fois",async()=>{
    const {f,input}=await plannedFixture(),key=randomUUID();
    const first=await unplanCentral(input,audit(),key);
    expect(await unplanCentral(input,audit(),key)).toEqual(first);
    expect(first.removed).toEqual(input.tasks.map(t=>t.id));
    const events=await pool.query("SELECT status,archived_at FROM public.planning_events WHERE of_id=$1",[f.of]);
    expect(events.rows).toHaveLength(2);
    expect(events.rows.every(e=>e.status==="CANCELLED" && e.archived_at)).toBe(true);
    expect((await pool.query("SELECT quantite_lancee::float8 AS quantity,statut FROM public.ordres_fabrication WHERE id=$1",[f.of])).rows).toEqual([{quantity:10,statut:"BROUILLON"}]);
    expect((await pool.query("SELECT id FROM public.of_operations WHERE of_id=$1",[f.of])).rows).toHaveLength(2);
    const snapshot=await readCentralSnapshot({from,to,limit:1000});
    expect(snapshot.tasks.filter(t=>t.ofId===f.of).every(t=>t.committed===null && t.commitment==="FORECAST")).toBe(true);
  });
  it("une opération verrouillée refuse tout le lot sans retirer le premier créneau",async()=>{
    const {f}=await plannedFixture();
    await pool.query("UPDATE public.planning_tasks SET locked=true,version=version+1 WHERE id=$1",["op:"+f.operations[1]]);
    const snapshot=await readCentralSnapshot({from,to,limit:1000});
    await expect(unplanCentral({from,to,revision:snapshot.revision,tasks:f.operations.map(id=>({id:"op:"+id,expectedVersion:snapshot.tasks.find(t=>t.id==="op:"+id)!.version}))},audit(),randomUUID())).rejects.toMatchObject({code:"PLANNING_UNPLAN_LOCKED"});
    expect((await pool.query("SELECT id FROM public.planning_events WHERE of_id=$1 AND archived_at IS NULL",[f.of])).rows).toHaveLength(2);
  });
  it("une modification concurrente refuse le retrait obsolète",async()=>{
    const {f,input}=await plannedFixture();
    await pool.query("UPDATE public.of_operations SET updated_at=clock_timestamp() WHERE id=$1",[f.operations[0]]);
    await expect(unplanCentral(input,audit(),randomUUID())).rejects.toMatchObject({code:"PLANNING_SIMULATION_OBSOLETE"});
    expect((await pool.query("SELECT id FROM public.planning_events WHERE of_id=$1 AND archived_at IS NULL",[f.of])).rows).toHaveLength(2);
  });
  it("une simulation ne modifie aucun engagement ; application atomique et replay idempotent",async()=>{
    const f=await fixture(),input=await intent(f.task),key=randomUUID();
    const first=await createCentralSimulation(input,audit(),key);
    expect(first.result.feasible).toBe(true);
    const replay=await createCentralSimulation(input,audit(),key);
    expect(replay.id).toBe(first.id);
    expect((await pool.query("SELECT committed_start FROM public.planning_tasks WHERE id=$1",[f.task])).rows[0].committed_start).toBeNull();
    const applyKey=randomUUID();
    const outputs=await Promise.all([applyCentralSimulation(first.id,first.revision,audit(),applyKey),applyCentralSimulation(first.id,first.revision,audit(),applyKey)]);
    expect(outputs[0]).toEqual(outputs[1]);
    expect((await pool.query("SELECT committed_start FROM public.planning_tasks WHERE id=$1",[f.task])).rows[0].committed_start).not.toBeNull();
    expect(Number((await pool.query("SELECT count(*) FROM public.planning_command_idempotency WHERE command='apply' AND key=$1",[applyKey])).rows[0].count)).toBe(1);
  });
  it("un changement concurrent invalide l'aperçu sans écriture partielle",async()=>{
    const f=await fixture(),s=await createCentralSimulation(await intent(f.task),audit(),randomUUID());
    await pool.query("INSERT INTO public.planning_resource_absences(resource_id,start_ts,end_ts,reason) VALUES($1,$2,$3,'Absence synthétique')",
      ["person:"+f.user,from,"2026-09-07T12:00:00Z"]);
    await expect(applyCentralSimulation(s.id,s.revision,audit(),randomUUID())).rejects.toMatchObject({code:"PLANNING_SIMULATION_OBSOLETE"});
    expect((await pool.query("SELECT committed_start FROM public.planning_tasks WHERE id=$1",[f.task])).rows[0].committed_start).toBeNull();
  });
  it("crée une seule fois les deux créneaux canoniques d’un OF, puis permet leur déplacement",async()=>{
    const f=await operationFixture(),input=await intent("op:"+f.operations[0]);
    const s=await createCentralSimulation(input,audit(),randomUUID());
    expect(s.result.feasible).toBe(true);
    expect(s.result.changes.filter(change=>f.operations.some(id=>change.taskId==="op:"+id))).toHaveLength(2);
    const key=randomUUID();
    await applyCentralSimulation(s.id,s.revision,audit(),key);
    await applyCentralSimulation(s.id,s.revision,audit(),key);
    const events=await pool.query("SELECT id,of_operation_id,start_ts,end_ts FROM public.planning_events WHERE of_id=$1 ORDER BY start_ts",[f.of]);
    expect(events.rows).toHaveLength(2);
    expect(events.rows.every(event=>typeof event.id==="string")).toBe(true);
    expect(new Date(events.rows[1].start_ts).getTime()).toBeGreaterThanOrEqual(new Date(events.rows[0].end_ts).getTime());
    const next=await intent("op:"+f.operations[0]);
    next.changes[0].earliestStart="2026-09-08T06:00:00.000Z";
    const moved=await createCentralSimulation(next,audit(),randomUUID());
    await applyCentralSimulation(moved.id,moved.revision,audit(),randomUUID());
    const updated=await pool.query("SELECT id,start_ts FROM public.planning_events WHERE of_id=$1 ORDER BY start_ts",[f.of]);
    expect(updated.rows.map(event=>event.id)).toEqual(events.rows.map(event=>event.id));
    expect(new Date(updated.rows[0].start_ts).toISOString()).toBe("2026-09-08T06:00:00.000Z");
  });
  it("la même clé ne peut pas être réutilisée pour un contenu différent",async()=>{
    const f=await fixture(),input=await intent(f.task),key=randomUUID();
    await createCentralSimulation(input,audit(),key);
    await expect(createCentralSimulation({...input,from:"2026-09-08T06:00:00Z"},audit(),key)).rejects.toMatchObject({code:"IDEMPOTENCY_KEY_REUSED"});
  });
  it("l’automatique choisit une capacité qualifiée et conserve le prérequis déjà engagé hors fenêtre",async()=>{
    const f=await operationFixture(),first=await createCentralSimulation(await intent("op:"+f.operations[0]),audit(),randomUUID());
    await applyCentralSimulation(first.id,first.revision,audit(),randomUUID());
    const previous=(await pool.query("SELECT start_ts,end_ts FROM public.planning_events WHERE of_operation_id=$1",[f.operations[0]])).rows[0];
    const input=await intent("op:"+f.operations[1]);
    const next={...input,from:"2026-09-10T06:00:00.000Z",to:"2026-09-20T18:00:00.000Z",
      changes:input.changes.map(change=>({...change,earliestStart:"2026-09-10T06:00:00.000Z",autoAssign:true}))};
    const proposal=await createCentralSimulation(next,audit(),randomUUID());
    expect(proposal.result.feasible).toBe(true);
    expect(proposal.result.changes).toHaveLength(1);
    expect(proposal.result.changes[0].taskId).toBe("op:"+f.operations[1]);
    expect(proposal.result.changes[0].after.start).toBe(next.from);
    await applyCentralSimulation(proposal.id,proposal.revision,audit(),randomUUID());
    expect((await pool.query("SELECT start_ts,end_ts FROM public.planning_events WHERE of_operation_id=$1",[f.operations[0]])).rows[0]).toEqual(previous);
  });
  it("évite les créneaux occupés d’un OF absent du planning et enregistre la proposition", async () => {
    const candidate = await operationFixture();
    const hidden = await operationFixture();
    const occupiedUntil = "2026-09-07T08:00:00.000Z";
    await pool.query(`
      INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,created_by,updated_by)
      VALUES(gen_random_uuid(),'OF_OPERATION','PLANNED','NORMAL',$1,$2,'Créneau masqué synthétique',$3,$4,$5,$6,$6)
    `, [hidden.of, hidden.operations[0], from, occupiedUntil, candidate.machine, actor]);
    await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='INCOMPLETE' WHERE id=$1", [hidden.of]);

    const snapshot = await readCentralSnapshot({ from, to, limit: 1000 });
    expect(snapshot.tasks.some(task => task.ofId === hidden.of)).toBe(false);
    const readEvents = async (ofId: number) => (await pool.query<{start_ts: Date; end_ts: Date; machine_id: string}>(`
      SELECT start_ts,end_ts,machine_id FROM public.planning_events WHERE of_id=$1 AND archived_at IS NULL ORDER BY start_ts
    `, [ofId])).rows;
    const occupied = await readEvents(hidden.of);
    const preview = await createOfAutoSimulation(candidate.of, from, false, audit(), randomUUID());
    expect(preview.result.feasible).toBe(true);
    expect(preview.result.changes).toHaveLength(2);
    expect(Date.parse(preview.result.changes[0].after.start)).toBeGreaterThanOrEqual(Date.parse(occupiedUntil));
    expect(await readEvents(candidate.of)).toEqual([]);

    await applyCentralSimulation(preview.id, preview.revision, audit(), randomUUID());
    expect(await readEvents(candidate.of)).toEqual(preview.result.changes.map(change => ({
      machine_id: candidate.machine,
      start_ts: new Date(change.after.start),
      end_ts: new Date(change.after.end),
    })));
    expect(await readEvents(hidden.of)).toEqual(occupied);
  });
  it("une machine devenue indisponible invalide la proposition sans créer de créneau",async()=>{
    const f=await operationFixture(),s=await createCentralSimulation(await intent("op:"+f.operations[0]),audit(),randomUUID());
    await pool.query("UPDATE public.machines SET is_available=false WHERE id=$1",[f.machine]);
    await expect(applyCentralSimulation(s.id,s.revision,audit(),randomUUID())).rejects.toMatchObject({code:"PLANNING_SIMULATION_OBSOLETE"});
    expect((await pool.query("SELECT id FROM public.planning_events WHERE of_id=$1",[f.of])).rows).toHaveLength(0);
  });
  it("reprend l’ordre de gamme existant lorsqu’aucun lien explicite n’est encore défini",async()=>{
    const f=await operationFixture();
    await pool.query("DELETE FROM public.planning_operation_dependencies WHERE predecessor_id=$1",["op:"+f.operations[0]]);
    const s=await createCentralSimulation(await intent("op:"+f.operations[0]),audit(),randomUUID());
    expect(s.result.feasible).toBe(true);
    const changes=f.operations.map(id=>s.result.changes.find(change=>change.taskId==="op:"+id)!);
    expect(changes.every(Boolean)).toBe(true);
    expect(Date.parse(changes[1].after.start)).toBeGreaterThanOrEqual(Date.parse(changes[0].after.end));
  });
  it("reprend le calendrier atelier unique sans inventer de capacité lorsqu’il manque",async()=>{
    const f=await operationFixture(),tx=await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("DELETE FROM public.planning_resource_calendars WHERE machine_id=$1",[f.machine]);
      // Only an unassigned workshop can use the single active calendar as a fallback.
      await tx.query("UPDATE public.planning_central_settings SET workshop_calendar_id=NULL WHERE singleton");
      await tx.query("UPDATE public.programmation_calendars SET active=(id=$1)",[f.calendar]);
      let resource=(await readCentralResources(tx,from,to)).find(r=>r.id==="machine:"+f.machine)!;
      expect(resource.availability[0].start).toBe(from);
      await tx.query("UPDATE public.programmation_calendars SET active=false WHERE id=$1",[f.calendar]);
      resource=(await readCentralResources(tx,from,to)).find(r=>r.id==="machine:"+f.machine)!;
      expect(resource.availability).toEqual([]);
    } finally {await tx.query("ROLLBACK");tx.release();}
  });
  it("un changement de profil sans effet sur les droits conserve la proposition",async()=>{
    const f=await fixture(),s=await createCentralSimulation(await intent(f.task),audit(),randomUUID());
    await pool.query("UPDATE public.users SET username=username||'-renamed' WHERE id=$1",[f.user]);
    await expect(applyCentralSimulation(s.id,s.revision,audit(),randomUUID())).resolves.toBeDefined();
  });
  it("l'arrêt d'activation côté serveur interdit toute application",async()=>{
    const f=await fixture(),s=await createCentralSimulation(await intent(f.task),audit(),randomUUID());
    await pool.query("UPDATE public.planning_central_settings SET activation='READ'");
    try {await expect(applyCentralSimulation(s.id,s.revision,audit(),randomUUID())).rejects.toMatchObject({code:"PLANNING_ACTIVATION_REQUIRED"});}
    finally {await pool.query("UPDATE public.planning_central_settings SET activation='COMMIT'");}
  });
  it("charge la file et le tableau ensemble avec les codes, et valide deux placements en une fois",async()=>{
    const f=await operationFixture(undefined,undefined,true);
    await pool.query("UPDATE public.ordres_fabrication SET client_id='901' WHERE id=$1",[f.of]);
    const read=(placement:'board'|'placed'|'backlog')=>readCentralSnapshot({from,to,of_id:f.of,limit:30,placement,include_coverage:false});
    const board=await read('board');
    const changes=f.operations.slice(0,2).map((id,i)=>{
      const task=board.tasks.find(t=>t.id==='op:'+id)!;
      expect(task.clientCode).toBe('E2E-CLIENT-901');
      expect(task).not.toHaveProperty('clientName');
      return {taskId:task.id,expectedVersion:task.version,earliestStart:i?'2026-09-08T08:00:00.000Z':from,resourceIds:['machine:'+f.machine]};
    });
    const batch=await createCentralSimulation({revision:board.revision,from,to,preserveCommitted:true,limitToRequestedTasks:true,
      manualPlacement:true,changes},audit(),randomUUID());
    expect(batch.result.feasible,JSON.stringify(batch.result.conflicts)).toBe(true);
    expect(batch.result.changes).toHaveLength(2);
    expect((await read('board')).tasks.filter(t=>t.committed)).toHaveLength(0);
    await applyCentralSimulation(batch.id,batch.revision,audit(),randomUUID());
    const next=await read('board'), placed=await read('placed'), backlog=await read('backlog');
    expect(next.tasks.filter(t=>t.committed)).toHaveLength(2);
    expect(backlog.tasks.length).toBeGreaterThan(0);
    expect(next.tasks.map(t=>t.id).sort()).toEqual([...new Set([...placed.tasks,...backlog.tasks].map(t=>t.id))].sort());
  },30000);
});
