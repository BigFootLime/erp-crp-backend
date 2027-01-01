import { readPlanningDeliveryImpacts } from "../repository/planning-delivery-impact";
import { relatedPlanningPhases } from "../domain/related-planning-phases";
import {activeSeriesLinks} from "../../production/repository/machining-series.repository";
import { readSharedFeed, readSharedLink } from "../../production/repository/shared-blank.repository";
import { attachCuttingSurplus, readCuttingSurplusProofs, summarizeCuttingSurplus, type CuttingSurplusIntent } from '../repository/cutting-surplus.repository';
import { committedCapacityMinutes, operationCapacityMinutes } from '../domain/central-scheduler';
import type { PoolClient } from "pg";
import { computeSchedule } from './central-compute';
import { dependencyClosure } from '../domain/central-dependencies';
import type { CentralPreviewInput } from '../validators/planning-central.validators';
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withPlanningCommand as command } from "../repository/planning-command.repository";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { centralCanonicalJson } from "../domain/central-canonical-json";
import { readAdditionalCapacityBookings, readCentralDependencies, readCentralSettings, readCentralSnapshot } from "../repository/planning-central.repository";
import { assertOperationResourceCompatible, assertResourceSchedulable, repoArchivePlanningEvent, syncPlanningCoordinates, type AuditContext } from "../repository/planning.repository";
import type { CentralSimulationInput, CentralUnplanInput } from "../validators/planning-central.validators";
import type { CapacityBooking, CentralSnapshot, ScheduleResult } from "../types/planning-central.types";
import { PROGRAMMING_ASSIGNEE_PREDICATE_SQL } from "../../production/repository/production-preparation.repository";
import { readSymmetricOfMemberTx } from "../../production/repository/symmetric-of-split.repository";
import {scopeClientUrgency,assertUrgencyResult} from './client-urgency-scope';
import { isPendingRecoveryPlanningTx } from '../repository/recovery-planning-permission.repository';
import { advanceInput, advanceSlots, advanceTasks, advanceWindow, assessAdvance, type OfAdvance } from '../domain/of-advance';
import { confirmAdvanceNeed, type AdvanceIdentity } from '../repository/of-advance.repository';

const levels: CentralSnapshot["activation"][] = ["OBSERVE","READ","SIMULATE","COMMIT","EXECUTE","LEARN"];
const noSlotChanges = (): ScheduleResult => ({ changes: [], forecasts: {}, conflicts: [], affected: [], feasible: true });
function commandResult(result:ScheduleResult):ScheduleResult {
  const affected=new Set(result.affected);
  return {...result,forecasts:Object.fromEntries(Object.entries(result.forecasts).filter(([id])=>affected.has(id)))};
}
function expandSelection(ids:Set<string>,pairs:Array<{leader:string;follower:string}>) {
    for(const {leader,follower} of pairs) if(ids.has(leader)||ids.has(follower)){ids.add(leader);ids.add(follower)}
    return ids
}

export async function unplanCentral(input: CentralUnplanInput, audit: AuditContext, key: string) {
  return command(audit,key,"unplan",input,async tx => {
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    const settings=await readCentralSettings(tx);
    assertCentralActivation(settings.activation,"COMMIT");
    if(settings.revision!==input.revision) throw stale();
    const requested=new Map(input.tasks.map(t=>[t.id,t.expectedVersion]));
    const all=expandSelection(new Set(requested.keys()),await activeSeriesLinks(tx));
    const snapshot=await readCentralSnapshot({from:input.from,to:input.to,limit:10000,includeTaskIds:[...all]},tx);
    const selected=[...all].map(id => {
      const task=snapshot.tasks.find(t=>t.id===id);
      if(!task || (requested.has(id) && task.version!==requested.get(id))) throw stale();
      if(!task.committed || task.locked || task.commitment!=="COMMITTED" || task.actual)
        throw new HttpError(409,"PLANNING_UNPLAN_LOCKED","Une opération commencée, terminée ou verrouillée ne peut pas être retirée du planning.");
      if(task.source!=="OPERATION" && !task.id.startsWith("version-program:"))
        throw new HttpError(409,"PLANNING_UNPLAN_UNSUPPORTED","Utilisez le parcours historique pour cette programmation.");
      return task;
    });
    for(const task of selected) {
      if(task.source==="OPERATION") {
        if(task.external||task.machiningSeries){
          const frozen=await tx.query("SELECT cc.ar_sent_at FROM public.ordres_fabrication o LEFT JOIN public.commande_client cc ON cc.id=o.commande_id WHERE o.id=$1 FOR UPDATE OF o",[task.ofId]);
          if(frozen.rows[0]?.ar_sent_at&&!await isPendingRecoveryPlanningTx(tx,task.ofId))throw new HttpError(409,"PLANNING_LOCKED_AFTER_AR","Le dossier figé nécessite le parcours de révision de l'OF.");
        }
        if(!task.machiningSeries || task.operationId===task.machiningSeries.leader){
          const events=await tx.query<{id:string;status:string}>("SELECT id::text,status::text FROM public.planning_events WHERE of_operation_id=$1::uuid AND archived_at IS NULL AND status<>'CANCELLED' FOR UPDATE",[task.operationId]);
          if((!events.rows.length&&!task.external) || events.rows.some(event=>event.status!=="PLANNED"))
            throw new HttpError(409,"PLANNING_UNPLAN_LOCKED","Un créneau commencé ou terminé ne peut pas être retiré.");
          for(const event of events.rows) await repoArchivePlanningEvent({id:event.id,audit,tx});
        }
      }
      await tx.query("UPDATE public.planning_tasks SET committed_start=NULL,committed_end=NULL,forecast_start=NULL,forecast_end=NULL,forecast_resource_ids=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1",[task.id]);
    }
    for (const task of selected) if(task.machiningSeries) {
      await syncPlanningCoordinates({tx,of_operation_id:task.operationId,of_id:task.ofId});
    }
    // Programming-only changes must advance the same revision as machine events.
    await tx.query("UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton");
    const ids=selected.map(t=>t.id), affected=new Set(ids);
    const dependencies=await readCentralDependencies(tx);
    let grew=true;
    while(grew) { grew=false; for(const d of dependencies) if(affected.has(d.predecessorId) && !affected.has(d.successorId)) {affected.add(d.successorId);grew=true;} }
    await tx.query("INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision) SELECT 'planning_tasks',unnest($1::text[]),revision FROM public.planning_central_settings WHERE singleton",[[...affected]]);
    await repoInsertAuditLog({user_id:audit.user_id,tx,ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,os:audit.os,browser:audit.browser,
      body:{event_type:"ACTION",action:"planning.central.unplan",page_key:audit.page_key,entity_type:"planning_tasks",entity_id:ids[0],path:audit.path,client_session_id:audit.client_session_id,
        details:{removed:ids,previous:selected.map(t=>({id:t.id,committed:t.committed})),affected:[...affected]}}});
    return {revision:(await readCentralSettings(tx)).revision,removed:ids,affected:[...affected]};
  });
}
export function assertCentralActivation(actual: CentralSnapshot["activation"], required: CentralSnapshot["activation"]) {
  if (levels.indexOf(actual) < levels.indexOf(required))
    throw new HttpError(409,"PLANNING_ACTIVATION_REQUIRED","Cette étape du planning central n'est pas encore activée.");
}
function stale() { return new HttpError(409,"PLANNING_SIMULATION_OBSOLETE",
  "Les données ont changé. Recalculez la simulation avant de l'appliquer.",{recalculate:true}); }
type SimulationInput = CentralSimulationInput & { cuttingSurplus?: CuttingSurplusIntent; planningScopeVersion?: 1; advance?: OfAdvance };

// Only this trusted path constructs an advance. A public generic simulation
// cannot supply a target, a scope or a synthetic set of OF changes.
export async function previewOfAdvance(request: AdvanceIdentity & { revision: string }, audit: AuditContext, key: string) {
  return command(audit, key, 'preview-of-advance', request, async tx => {
    const settings = await readCentralSettings(tx);
    assertCentralActivation(settings.activation, 'SIMULATE');
    if (settings.revision !== request.revision) throw stale();
    const candidate = await confirmAdvanceNeed(tx, request);
    const { ofId, token, targetDay, count } = candidate;
    const advance = { ofId, token, targetDay, count };
    const window = advanceWindow(targetDay, Date.now());
    const own = await readCentralSnapshot({ ...window, of_id: ofId, completeOf: true, limit: 10000 }, tx, false);
    if (own.revision !== request.revision || own.nextCursor) throw stale();
    const input = advanceInput(advance, window, own);
    const { id, revision, result } = await createCentralSimulationTx(input, audit, tx);
    return { id, revision, ofId, token, targetDay, feasible: result.feasible,
      notice: result.conflicts[0]?.message ?? null, slots: advanceSlots(advanceTasks(own, advance), own, result) };
  });
}
async function assertCuttingSurplusInput(input: SimulationInput, tx: PoolClient) {
  if (!input.cuttingSurplus) return [];
  const { ofId, token, debitIds } = input.cuttingSurplus;
  const proofs = await readCuttingSurplusProofs(tx, [ofId]);
  const candidate = summarizeCuttingSurplus(proofs);
  if (candidate.token !== token || !candidate.blanks || candidate.pieces === null ||
      candidate.debitIds.join() !== debitIds.join()) throw stale();
  return proofs;
}

async function simulationSnapshot(input:SimulationInput,tx:PoolClient) {
  const dependencies=await readCentralDependencies(tx);
  const links=await activeSeriesLinks(tx);
  const scope=links.flatMap(({leader,follower})=>[{
    predecessorId:leader,successorId:follower,transferQuantity:null,releasedQuantity:0,lagMinutes:0
  },{
    predecessorId:follower,successorId:leader,transferQuantity:null,releasedQuantity:0,lagMinutes:0
  }]);
  let included: Set<string>;
  try {
    const ids = input.changes.map(change => change.taskId);
    included = dependencyClosure([...dependencies,...scope],ids,input.limitToRequestedTasks && !input.manualPlacement ? 'upstream' : 'both');
    if (input.limitToRequestedTasks && !input.manualPlacement) {
      // Preserve commitments on other resources that directly depend on a requested step.
      const requested = expandSelection(new Set(ids),links);
      for (const edge of dependencies) if (requested.has(edge.predecessorId)) included.add(edge.successorId);
    }
  }
  catch { throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','Cette chaîne dépasse 10 000 opérations.'); }
  const query={from:input.from,to:input.to,limit:10000,includeTaskIds:[...included]};
  const selected=await readCentralSnapshot({...query,taskIdsOnly:true},tx,false);
  if(selected.nextCursor)throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','Cette chaîne dépasse 10 000 opérations.');
  const byId=new Map(selected.tasks.map(t=>[t.id,t]));
  const ids=new Set(selected.tasks.flatMap(t=>t.resourceIds));
  for(const change of input.changes){
    for(const id of change.resourceIds??[])ids.add(id);
    if(change.autoAssign)for(const id of byId.get(change.taskId)?.eligibleResourceIds??[])ids.add(id);
  }
  // A machine and its posts can share physical capacity. Include every alias,
  // all competing reservations, and the complete dependency closure.
  const capacities=new Set(selected.resources.filter(r=>ids.has(r.id)).map(r=>r.capacityId??r.id));
  const capacityResourceIds=selected.resources.filter(r=>ids.has(r.id)||capacities.has(r.capacityId??r.id)).map(r=>r.id);
  const snapshot=await scopeClientUrgency(await readCentralSnapshot({...query,capacityResourceIds,committedCapacityOnly:input.limitToRequestedTasks},tx,false),input,tx);
  const temporarilyLocked=new Set<string>();
  if(input.preserveCommitted){
    const explicitMoves=new Set(input.limitToRequestedTasks
      ? input.changes.filter(change=>change.rescheduleCommitted).map(change=>change.taskId)
      : []);
    expandSelection(explicitMoves,links);
    // Keep all other commitments fixed, including dependent operations on another resource.
    for(const task of snapshot.tasks) if(task.committed && !explicitMoves.has(task.id) && !task.locked) {
      if(input.manualPlacement) temporarilyLocked.add(task.id);
      task.locked=true;
    }
  }
  if (input.cuttingSurplus) {
    attachCuttingSurplus(snapshot.tasks, await assertCuttingSurplusInput(input, tx), input.cuttingSurplus);
    const moving = new Set(input.changes.map(change => change.taskId));
    for (const task of snapshot.tasks) {
      if (!moving.has(task.id)) {
        task.locked = true;
        continue;
      }
      const resource = snapshot.resources.find(item => item.id === task.resourceIds[0]);
      if (task.committed && resource)
        task.cuttingCapacityFloorMinutes = committedCapacityMinutes(resource, task.committed, input.from);
    }
  }
  const capacityBookings = await readAdditionalCapacityBookings(tx, input.from, input.to, capacityResourceIds, snapshot.tasks);
  return { ...snapshot, capacityBookings, temporarilyLocked };
}

export async function previewCentralWindow(input: CentralPreviewInput, signal?: AbortSignal) {
  const tx = await pool.connect();
  let snapshot: CentralSnapshot;
  let capacityBookings: CapacityBooking[];
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    snapshot = await readCentralSnapshot({from:input.from,to:input.to,limit:10000,snapshot_revision:input.revision},tx,false);
    assertCentralActivation(snapshot.activation,'SIMULATE');
    if (snapshot.nextCursor) throw new HttpError(422,'PLANNING_WINDOW_TOO_DENSE','La fenêtre dépasse 10 000 opérations.');
    let included: Set<string>;
    try { included=dependencyClosure(await readCentralDependencies(tx),snapshot.tasks.map(t=>t.id),'both'); }
    catch { throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','Cette chaîne dépasse 10 000 opérations.'); }
    if (included.size > snapshot.tasks.length) snapshot = await readCentralSnapshot({from:input.from,to:input.to,limit:10000,includeTaskIds:[...included]},tx,false);
    if (snapshot.nextCursor) throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','La chaîne dépasse 10 000 opérations.');
    capacityBookings = await readAdditionalCapacityBookings(tx, input.from, input.to, snapshot.resources.map(resource => resource.id), snapshot.tasks);
    await tx.query('COMMIT');
  } catch (error) { await tx.query('ROLLBACK'); throw error; } finally { tx.release(); }
  const search = input.search?.toLocaleLowerCase('fr') ?? '';
  const requested = snapshot.tasks.filter(t=>!t.committed&&!t.locked&&t.commitment!=='DONE'&&t.commitment!=='STARTED'&&
    (!input.resource_id||t.resourceIds.includes(input.resource_id)||t.forecastResourceIds?.includes(input.resource_id))&&
    [t.reference,t.ofNumber,t.label].some(v=>v?.toLocaleLowerCase('fr').includes(search)))
    .map(t=>({taskId:t.id,earliestStart:input.earliestStart,autoAssign:input.autoAssign&&t.source==='OPERATION'}));
  const result = await computeSchedule({tasks:snapshot.tasks,resources:snapshot.resources,dependencies:snapshot.dependencies,from:input.from,requested,reserveOperationMargin:true,capacityBookings},signal);
  const current = await readCentralSettings();
  return {readOnly:true as const,revision:snapshot.revision,stale:current.revision!==snapshot.revision,
    examined:snapshot.tasks.length,requested:requested.length,result,
    tasks:snapshot.tasks.map(({id,label,ofNumber,reference})=>({id,label,ofNumber,reference}))};
}
export async function createCentralSimulation(input:SimulationInput,audit:AuditContext,key:string) {
  return command(audit,key,"simulate",input,tx => createCentralSimulationTx(input, audit, tx));
}

async function createCentralSimulationTx(input: SimulationInput, audit: AuditContext, tx: PoolClient) {
    // Optimistic reads avoid blocking another planner's commit while calculating.
    // Every canonical writer advances the durable revision; check both boundaries.
    const before=await readCentralSettings(tx);
    const snapshot = input.cuttingSurplus && !input.changes.length ? null : await simulationSnapshot(input, tx);
    if (!snapshot) await assertCuttingSurplusInput(input, tx);
    assertCentralActivation(snapshot?.activation ?? before.activation, "SIMULATE");
    if ((snapshot && snapshot.revision !== input.revision) || before.revision !== input.revision ||
        (await readCentralSettings(tx)).revision !== input.revision) throw stale();
    if (snapshot?.nextCursor) throw new HttpError(422,"PLANNING_WINDOW_TOO_DENSE","Réduisez la fenêtre de simulation.");
    const tasksById = new Map(snapshot?.tasks.map(t => [t.id,t]));
    for(const change of input.changes) {
      const task=tasksById.get(change.taskId);
      if(!task || task.version!==change.expectedVersion)throw stale();
    }
    const align = !!input.advance && input.changes.every(change => change.autoAssign && !change.rescheduleCommitted);
    const calculated = snapshot ? assertUrgencyResult(commandResult(await computeSchedule({tasks:snapshot.tasks,resources:snapshot.resources,dependencies:snapshot.dependencies,
      ...(align ? { advanceFinishBy: input.to } : {}),
      from:input.from,requested:input.changes,reserveOperationMargin:true,limitToRequestedTasks:input.limitToRequestedTasks,manualPlacement:input.manualPlacement,capacityBookings:snapshot.capacityBookings})),snapshot,input) : noSlotChanges();
    const result = input.advance && snapshot ? assessAdvance({ ...input, advance: input.advance }, snapshot, calculated) : calculated;
    if (snapshot && input.manualPlacement && result.feasible) {
      result.deliveryImpacts = await readPlanningDeliveryImpacts(tx, snapshot.tasks, result);
    }
    // Keep the accepted lower bounds and explicit resources, never a second
    // optimisation under the apply lock. Apply still recalculates every slot
    // from current data and rejects any difference before writing an event.
    const proposed = new Map(result.changes.map(change => [change.taskId, change]));
    const replay = align && result.feasible ? { ...input, changes:input.changes.map(change => {
      const move = proposed.get(change.taskId);
      if (!move || move.resourceIds.length !== 1) throw stale();
      return { ...change, autoAssign:false, resourceIds:move.resourceIds, earliestStart:move.after.start };
    }) } : input;
    const latest=(await tx.query<{revision:string}>('SELECT revision::text FROM public.planning_central_settings WHERE singleton FOR SHARE')).rows[0];
    if(latest.revision!==input.revision)throw stale();
    const {rows}=await tx.query<{id:string}>(`INSERT INTO public.planning_simulations(created_by,base_revision,request,result)
      VALUES($1,$2,$3::jsonb,$4::jsonb) RETURNING id::text`,[audit.user_id,input.revision,JSON.stringify(replay.preserveCommitted ? {...replay,planningScopeVersion:1} : replay),JSON.stringify(result)]);
    const related = snapshot && input.manualPlacement && !result.feasible
      ? relatedPlanningPhases(result,tasksById,new Set(input.changes.map(c=>c.taskId)),snapshot.temporarilyLocked)
      : [];
    return {id:rows[0].id,revision:input.revision,result,...(related.length ? {related} : {})};
}
export async function getCentralSimulation(id:string,audit:AuditContext) {
  const {rows}=await pool.query("SELECT id,base_revision::text AS revision,result,status,created_at FROM public.planning_simulations WHERE id=$1::uuid AND created_by=$2",
    [id,audit.user_id]);
  if(!rows[0])throw new HttpError(404,"PLANNING_SIMULATION_NOT_FOUND","Simulation introuvable.");
  return rows[0];
}
async function auditApplication(tx:PoolClient,audit:AuditContext,id:string,result:ScheduleResult,cuttingSurplus?:CuttingSurplusIntent) {
  await repoInsertAuditLog({user_id:audit.user_id,tx,ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,
    os:audit.os,browser:audit.browser,body:{event_type:"ACTION",action:"planning.central.apply",page_key:audit.page_key,
      entity_type:"planning_simulations",entity_id:id,path:audit.path,client_session_id:audit.client_session_id,
      details:{changes:result.changes,...(cuttingSurplus?{cuttingSurplus}:{})}}});
}
export async function applyCentralSimulation(id:string,revision:string,audit:AuditContext,key:string) {
  return command(audit,key,"apply",{id,revision},async tx=>{
    const {rows:states}=await tx.query<{revision:string;activation:CentralSnapshot["activation"]}>(
      "SELECT revision::text,activation FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    assertCentralActivation(states[0].activation,"COMMIT");
    const {rows}=await tx.query<{base_revision:string;request:SimulationInput;result:ScheduleResult;status:string}>(
      "SELECT base_revision::text,request,result,status FROM public.planning_simulations WHERE id=$1::uuid AND created_by=$2 FOR UPDATE",
      [id,audit.user_id]);
    const simulation=rows[0];
    if(!simulation)throw new HttpError(404,"PLANNING_SIMULATION_NOT_FOUND","Simulation introuvable.");
    if(simulation.status!=="PREVIEW")throw new HttpError(409,"PLANNING_SIMULATION_ALREADY_USED","Cette simulation a déjà été traitée.");
    if(states[0].revision!==revision || simulation.base_revision!==revision)throw stale();
    if(!simulation.result.feasible)throw new HttpError(409,"PLANNING_SIMULATION_INFEASIBLE","Résolvez les conflits de la simulation.");
    const input=simulation.request;
    // Older whole-OF previews could include work exclusively owned by another OF.
    if (input.preserveCommitted && input.planningScopeVersion !== 1) throw stale();
    if (input.advance) {
      const currentNeed = await confirmAdvanceNeed(tx, input.advance);
      if (currentNeed.targetDay !== input.advance.targetDay || currentNeed.count !== input.advance.count ||
          simulation.result.changes.some(change => Date.parse(change.after.start) <= Date.now())) throw stale();
    }
    if (input.cuttingSurplus && (Date.now() >= Date.parse(input.cuttingSurplus.expiresAt) ||
        simulation.result.changes.some(change => Date.parse(change.after.start) < Date.now()))) throw stale();
    const current = input.cuttingSurplus && !input.changes.length ? null : await simulationSnapshot(input, tx);
    if (!current) await assertCuttingSurplusInput(input, tx);
    // Recompute from canonical state, never trust a client-supplied or outdated schedule result.
    const calculated = current ? assertUrgencyResult(commandResult(await computeSchedule({tasks:current.tasks,resources:current.resources,dependencies:current.dependencies,from:input.from,requested:input.changes,reserveOperationMargin:true,limitToRequestedTasks:input.limitToRequestedTasks,manualPlacement:input.manualPlacement,capacityBookings:current.capacityBookings})),current,input)
      : noSlotChanges();
    const result = input.advance && current ? assessAdvance({ ...input, advance: input.advance }, current, calculated) : calculated;
    if(!result.feasible || centralCanonicalJson(result.changes)!==centralCanonicalJson(simulation.result.changes))throw stale();
    if (current && simulation.result.deliveryImpacts) {
      result.deliveryImpacts = await readPlanningDeliveryImpacts(tx, current.tasks, result);
      if (centralCanonicalJson(result.deliveryImpacts) !== centralCanonicalJson(simulation.result.deliveryImpacts)) throw stale();
    }
    if (input.limitToRequestedTasks) {
      const requestedIds = new Set(input.changes.map(change => change.taskId));
      for(const task of current?.tasks ?? []) if(requestedIds.has(task.id)&&task.machiningSeries)
        requestedIds.add("op:"+task.machiningSeries.leader);
      if (result.changes.some(change => !requestedIds.has(change.taskId))) throw stale();
    }
    // Batch moves can exchange slots; exclusions are checked against the final transaction state.
    await tx.query("SET CONSTRAINTS planning_events_machine_no_overlap,planning_events_poste_no_overlap DEFERRED");
    const tasksById=new Map(current?.tasks.map(t=>[t.id,t]));
    const replanOfs = new Set(input.changes.flatMap(change => {
      const task = tasksById.get(change.taskId);
      return change.rescheduleCommitted && task?.ofId && task.commitment === 'COMMITTED' && task.committed ? task.machiningSeries ? [task.machiningSeries.baseOfId,task.machiningSeries.additionalOfId] : [task.ofId] : [];
    }));
    for(const change of result.changes) {
      const task=tasksById.get(change.taskId)!;
      // The preview shows dependent displacements. A manual move can carry
      // committed successors of the same OF, but never releases another OF.
      const explicitReschedule = task.commitment === 'COMMITTED' && Boolean(task.committed) && task.ofId !== null && replanOfs.has(task.ofId);
      if(task.locked || task.commitment==="STARTED" || task.commitment==="DONE")throw stale();
      if(task.source==="DRAFT")throw new HttpError(409,"PLANNING_DRAFT_NOT_COMMITTABLE","Définissez les opérations avant d'engager la capacité.");
      if(task.external){
        if(task.external.packages.some(p=>p.departedAt))throw stale();
        const orderLock=await tx.query(`SELECT cc.ar_sent_at FROM public.ordres_fabrication o
          LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
          LEFT JOIN public.commande_client cc ON cc.id=COALESCE(o.commande_id,l.commande_id) WHERE o.id=$1 FOR UPDATE OF o`,[task.ofId]);
        if(orderLock.rows[0]?.ar_sent_at&&!explicitReschedule&&!input.urgency&&!await isPendingRecoveryPlanningTx(tx,task.ofId))throw new HttpError(409,"PLANNING_LOCKED_AFTER_AR","Sélectionnez explicitement le créneau déjà placé pour le déplacer.");
        const lock=await tx.query('SELECT id FROM public.of_operations WHERE id=$1::uuid FOR UPDATE',[task.operationId]);
        if(!lock.rowCount)throw stale();
        const legacy=await tx.query<{id:string;status:string}>("SELECT id::text,status::text FROM public.planning_events WHERE of_operation_id=$1::uuid AND archived_at IS NULL AND status<>'CANCELLED' FOR UPDATE",[task.operationId]);
        if(legacy.rows.some(event=>event.status!=='PLANNED'))throw stale();
        for(const event of legacy.rows)await repoArchivePlanningEvent({id:event.id,audit,tx});
        await tx.query(`UPDATE public.planning_tasks SET committed_start=$2,committed_end=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[task.id,change.after.start,change.after.end]);
        await tx.query('UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton');
        await tx.query(`INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision)
          SELECT 'planning_tasks',$1,revision FROM public.planning_central_settings WHERE singleton`,[task.id]);
      } else if(task.source==="OPERATION") {
        const r=change.resourceIds[0],resource={machine_id:r.startsWith("machine:")?r.slice(8):null,poste_id:r.startsWith("poste:")?r.slice(6):null};
        if(change.resourceIds.length!==1 || (!resource.machine_id && !resource.poste_id))
          throw new HttpError(422,"PLANNING_RESOURCE_INVALID","Ressource d'opération incompatible.");
        await assertResourceSchedulable(tx,resource);
        const companion=task.machiningSeries ? tasksById.get("op:"+task.machiningSeries.follower) : undefined;
        if(task.machiningSeries && (!resource.machine_id || task.operationId!==task.machiningSeries.leader ||
          !companion || companion.locked || companion.machiningSeries?.groupId!==task.machiningSeries.groupId ||
          companion.commitment!==task.commitment || !companion.eligibleResourceIds.includes(r))) throw stale();
        if(companion) {
          const both=await tx.query(`SELECT op.id FROM public.of_operations op WHERE op.id=ANY($1::uuid[])
            AND (to_jsonb(op)->>'machining_series_leader_id')::uuid=$2::uuid ORDER BY op.id FOR UPDATE`,[[task.operationId,companion.operationId],task.operationId]);
          if (both.rowCount!==2) throw stale();
          await assertOperationResourceCompatible({tx,of_operation_id:companion.operationId,resource});
          const frozen=await tx.query(`SELECT cc.ar_sent_at FROM public.ordres_fabrication o
            LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
            LEFT JOIN public.commande_client cc ON cc.id=COALESCE(o.commande_id,l.commande_id)
            WHERE o.id=$1 FOR UPDATE OF o`,[companion.ofId]);
          if(frozen.rows[0]?.ar_sent_at&&!explicitReschedule&&!input.urgency&&!await isPendingRecoveryPlanningTx(tx,companion.ofId))
            throw new HttpError(409,"PLANNING_LOCKED_AFTER_AR","La seconde commande de la série est déjà confirmée.");
        }
        await assertOperationResourceCompatible({tx,of_operation_id:task.operationId,resource});
        const lock=await tx.query(`SELECT cc.ar_sent_at FROM public.ordres_fabrication o
          LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
          LEFT JOIN public.commande_client cc ON cc.id=COALESCE(o.commande_id,l.commande_id) WHERE o.id=$1 FOR UPDATE OF o`,[task.ofId]);
        if(lock.rows[0]?.ar_sent_at&&!explicitReschedule&&!input.urgency&&!await isPendingRecoveryPlanningTx(tx,task.ofId))throw new HttpError(409,"PLANNING_LOCKED_AFTER_AR","Sélectionnez explicitement le créneau déjà placé pour le déplacer.");
        const existing=await tx.query<{id:string}>(`SELECT id FROM public.planning_events WHERE of_operation_id=$1::uuid
          AND archived_at IS NULL AND status<>'CANCELLED' FOR UPDATE`,[task.operationId]);
        if(existing.rows.length>1)throw new HttpError(409,"PLANNING_SPLIT_OPERATION","Cette opération possède plusieurs créneaux à rapprocher.");
        if(existing.rows[0]) await tx.query(`UPDATE public.planning_events SET start_ts=$2,end_ts=$3,machine_id=$4,poste_id=$5,
          updated_by=$6,updated_at=clock_timestamp() WHERE id=$1`,[existing.rows[0].id,change.after.start,change.after.end,resource.machine_id,resource.poste_id,audit.user_id]);
        else await tx.query(`INSERT INTO public.planning_events(id,kind,status,priority,of_id,of_operation_id,title,start_ts,end_ts,machine_id,poste_id,created_by,updated_by)
          VALUES(gen_random_uuid(),'OF_OPERATION','PLANNED','NORMAL',$1,$2,$3,$4,$5,$6,$7,$8,$8)`,
          [task.ofId,task.operationId,companion ? task.label+" · "+task.ofNumber+" + "+companion.ofNumber : task.label,change.after.start,change.after.end,resource.machine_id,resource.poste_id,audit.user_id]);
        if(companion) await syncPlanningCoordinates({tx,of_operation_id:companion.operationId,of_id:companion.ofId});
        // Keep the OF workspace on the same canonical coordinates as legacy planning.
        // In particular, unplanning clears the assignment; applying again must restore it.
        await syncPlanningCoordinates({tx,of_operation_id:task.operationId,of_id:task.ofId});
      } else if(task.id.startsWith("version-program:")) {
        const person=change.resourceIds[0];
        if(!person?.startsWith("person:") || change.resourceIds.length!==1)throw new HttpError(422,"PLANNING_PROGRAMMER_REQUIRED","Sélectionnez un programmeur.");
        const eligible=await tx.query(`SELECT u.id FROM public.users u WHERE u.id=$1 AND ${PROGRAMMING_ASSIGNEE_PREDICATE_SQL} FOR SHARE OF u`,[Number(person.slice(7))]);
        if(!eligible.rowCount)throw new HttpError(422,"PROGRAMMER_REQUIRED","Sélectionnez un responsable actif habilité à la programmation.");
        const definition=await tx.query(`SELECT p.assignee_id,EXISTS(SELECT 1 FROM public.ordres_fabrication o
          WHERE o.piece_technique_version_id=p.piece_technique_version_id AND o.technical_snapshot_sha256 IS NOT NULL) AS frozen
          FROM public.piece_version_programming_tasks p WHERE p.id=$1::uuid FOR UPDATE OF p`,[task.programmingId]);
        if(definition.rows[0]?.frozen && Number(definition.rows[0].assignee_id)!==Number(person.slice(7)))
          throw new HttpError(409,"PROGRAMMING_DEFINITION_FROZEN","La réaffectation de cette définition figée nécessite sa révision technique.");
        await tx.query("UPDATE public.piece_version_programming_tasks SET assignee_id=$2,updated_at=clock_timestamp(),updated_by=$3 WHERE id=$1::uuid",
          [task.programmingId,Number(person.slice(7)),audit.user_id]);
        await tx.query("UPDATE public.planning_tasks SET committed_start=$2,committed_end=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [task.id,change.after.start,change.after.end]);
      } else throw new HttpError(409,"PLANNING_LEGACY_PROGRAMMING_REVIEW","Cette programmation utilise encore le parcours de déplacement historique.");
    }
    try {
      await tx.query("SET CONSTRAINTS planning_events_machine_no_overlap,planning_events_poste_no_overlap IMMEDIATE");
    } catch (error) {
      const violation = error as { code?: string; constraint?: string } | null;
      if (violation?.code === "23P01" &&
        (violation.constraint === "planning_events_machine_no_overlap" || violation.constraint === "planning_events_poste_no_overlap")) {
        throw stale();
      }
      throw error;
    }
    if (input.cuttingSurplus) {
      await tx.query('UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton');
      await tx.query(`
        INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision)
        SELECT 'planning_tasks',t.id,s.revision FROM public.planning_central_settings s
        CROSS JOIN public.planning_tasks t JOIN public.of_operations op ON op.id=t.operation_id
        WHERE s.singleton AND op.of_id=$1`, [input.cuttingSurplus.ofId]);
    }
    const final=await readCentralSettings(tx);
    await tx.query("UPDATE public.planning_simulations SET status='APPLIED',applied_at=clock_timestamp(),applied_revision=$2 WHERE id=$1::uuid",[id,final.revision]);
    await auditApplication(tx,audit,id,result,input.cuttingSurplus);
    return {id,revision:final.revision,result};
  });
}

/** Read the complete OF and necessary programming tasks, independently of the selected UI view. */
export async function createOfAutoSimulation(ofId:number,earliestStart:string,autoAssign:boolean,audit:AuditContext,key:string){
  // A duration update can land between the read-only OF snapshot and the
  // simulation. Nothing has been presented or committed on this 409. Rebuild
  // the complete task set once. Never alter or replay a reviewed proposal.
  try {
    return await previewCompleteOf(ofId, earliestStart, autoAssign, audit, key);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409 || error.code !== 'PLANNING_SIMULATION_OBSOLETE') throw error;
    return previewCompleteOf(ofId, earliestStart, autoAssign, audit, key);
  }
}

async function previewCompleteOf(ofId:number,earliestStart:string,autoAssign:boolean,audit:AuditContext,key:string){
 const from=earliestStart,to=new Date(Date.parse(from)+42*86400000).toISOString();
 const tx=await pool.connect();let tasks:CentralSnapshot['tasks'];let revision:string;
 try{
  await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const own=await readCentralSnapshot({from,to,of_id:ofId,completeOf:true,limit:10000},tx,false);
  if(!own.tasks.length)throw new HttpError(409,'PLANNING_OF_NOT_READY','Cet OF ne possède pas de dossier validé à planifier.');
  if(own.nextCursor)throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','Cet OF dépasse la capacité du calcul.');
  // A shared cut must also place the other reference's independent downstream
  // steps. The scheduler still reserves a common machine cycle exactly once.
  const link=await readSharedLink(tx,ofId);
  const partnerId=link && (ofId===link.base_of_id ? link.additional_of_id : link.base_of_id);
  const seeds=own.tasks.map(t=>t.id);
  if(link && partnerId){
    const feed=await readSharedFeed(tx,link);
    if(!feed?.source_current || !feed.follower_current || (link.mode==="SHARED_CYCLE" && !feed.joint))
      throw new HttpError(409,"SHARED_BLANK_PLANNING_NOT_READY","Validez les dossiers de "+link.base_number+" et "+link.additional_number+" avant de planifier le brut partagé.");
    const partner=await readCentralSnapshot({from,to,of_id:partnerId,completeOf:true,limit:10000},tx,false);
    if(partner.nextCursor)throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','Les opérations des deux OF dépassent la capacité du calcul.');
    seeds.push(...partner.tasks.map(t=>t.id));
  }
  let linked:Set<string>;
  try { linked=dependencyClosure(await readCentralDependencies(tx),seeds,'upstream'); }
 catch { throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','La chaîne de cet OF dépasse la capacité du calcul.'); }
  const complete=await readCentralSnapshot({from,to,includeTaskIds:[...linked],taskIdsOnly:true,limit:10000},tx,false);
  if(complete.nextCursor)throw new HttpError(422,'PLANNING_CHAIN_TOO_DENSE','La chaîne de cet OF dépasse la capacité du calcul.');
  const member=await readSymmetricOfMemberTx(tx,ofId);
  const commonOfId=member && member.member_role!=="COMMON" ? member.common_of_id : undefined;
  tasks=complete.tasks.filter(t=>t.ofId===ofId||(partnerId!==null&&t.ofId===partnerId)||t.ofId===commonOfId||t.source==='PROGRAMMING'&&linked.has(t.id));revision=complete.revision;
  await tx.query('COMMIT');
 }catch(e){await tx.query('ROLLBACK');throw e;}finally{tx.release();}
 const changes=tasks.filter(t=>!t.committed&&!t.locked&&t.commitment!=='DONE'&&t.commitment!=='STARTED').map(t=>({taskId:t.id,expectedVersion:t.version,earliestStart,autoAssign:autoAssign&&t.source==='OPERATION'}));
 if(!changes.length)throw new HttpError(409,'PLANNING_OF_ALREADY_PLACED','Les opérations de cet OF sont déjà engagées ou démarrées.');
 if(changes.length>100)throw new HttpError(422,'PLANNING_OF_TOO_DENSE','Cet OF dépasse 100 opérations. Préparez son découpage avec le planificateur.');
 const intent={revision,from,to,changes,preserveCommitted:true,limitToRequestedTasks:true as const};
 return {...await createCentralSimulation(intent,audit,key),intent,tasks};
}

/** Reuses the same calendar, dependencies and conflict checks as a normal move. */
export async function createCuttingSurplusSimulation(ofId: number, token: string, audit: AuditContext, key: string) {
  return command(audit, key, 'simulate-cutting-surplus', { ofId, token }, async tx => {
    const settings = await readCentralSettings(tx);
    assertCentralActivation(settings.activation, 'SIMULATE');
    const proofs = await readCuttingSurplusProofs(tx, [ofId]);
    const candidate = summarizeCuttingSurplus(proofs);
    if (candidate.token !== token || !candidate.blanks) throw stale();
    if (candidate.pieces === null) throw new HttpError(409, 'CUTTING_SURPLUS_YIELD_REQUIRED',
      'Le rendement de découpe ou le chemin des opérations ne permet pas de chiffrer automatiquement ces bruts.');
    const phase = proofs[0].phase;
    const dates = (await tx.query<{ task_id: string; end_at: string | null }>(`
      SELECT t.id AS task_id,(SELECT max(e.end_ts)::text FROM public.planning_events e
        WHERE e.of_operation_id=op.id AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS end_at
      FROM public.planning_tasks t JOIN public.of_operations op ON op.id=t.operation_id
      WHERE op.of_id=$1 AND op.phase>$2 AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      ORDER BY t.id LIMIT 101`, [ofId, phase])).rows;
    if (!dates.length || dates.length > 100) throw new HttpError(409, 'CUTTING_SURPLUS_OPERATIONS_UNAVAILABLE',
      'Les opérations suivantes doivent être disponibles dans le planning.');
    const now = Date.now();
    const from = new Date(Math.ceil((now + 60_000) / 60_000) * 60_000).toISOString();
    const lastSlot = Math.max(Date.parse(from), ...dates.flatMap(row => row.end_at ? [Date.parse(row.end_at)] : []));
    const to = new Date(lastSlot + 42 * 86400000).toISOString();
    if (Date.parse(to) - Date.parse(from) > 367 * 86400000) throw new HttpError(409, 'CUTTING_SURPLUS_WINDOW_TOO_LONG',
      'Un créneau est trop éloigné. Reprenez le planning de l’OF depuis sa fiche.');
    const selected = await readCentralSnapshot({ from, to, limit: 1000, of_id: ofId,
      includeTaskIds: dates.map(row => row.task_id), taskIdsOnly: true }, tx, false);
    const considered = selected.tasks;
    if (selected.revision !== settings.revision || considered.length !== dates.length) throw stale();
    const closedOperations = considered.filter(task => task.locked || task.commitment === 'STARTED' || task.commitment === 'DONE').length;
    const movable = considered.filter(task => !task.external && task.committed &&
      task.commitment === 'COMMITTED' && !task.locked);
    const nextStarts = movable.map(task => Date.parse(task.committed!.start)).filter(start => start > now);
    const expiresAt = new Date(Math.min(now + 300_000, ...nextStarts)).toISOString();
    const cuttingSurplus = { ofId, token, debitIds: candidate.debitIds, expiresAt };
    attachCuttingSurplus(considered, proofs, cuttingSurplus);
    const tooShort = movable.filter(task => {
      if (!task.cuttingSurplusPieces) return false;
      const resource = selected.resources.find(item => item.id === task.resourceIds[0]);
      const estimate = resource && (task.resourceEstimates?.[resource.id] ?? task.estimate);
      if (!resource || !estimate || estimate.unitMinutes <= 0) throw new HttpError(409, 'CUTTING_SURPLUS_DURATION_REQUIRED',
        'Renseignez la ressource et le temps unitaire des opérations restantes.');
      return operationCapacityMinutes(task, estimate) > committedCapacityMinutes(resource, task.committed!, from) + 1e-6;
    });
    const affected = dependencyClosure(selected.dependencies, tooShort.map(task => task.id), 'downstream');
    const changes = movable.filter(task => affected.has(task.id)).map(task => ({
      taskId: task.id, expectedVersion: task.version, rescheduleCommitted: true as const,
      earliestStart: new Date(Math.max(Date.parse(from), Date.parse(task.committed!.start))).toISOString(),
    }));
    const input = { revision: selected.revision, from, to, changes, cuttingSurplus };
    const simulation = await createCentralSimulationTx(input, audit, tx);
    const endings = considered.map(task => simulation.result.forecasts[task.id]?.end ??
      task.actual?.end ?? task.committed?.end ?? null);
    const projectedCompletion = simulation.result.feasible && endings.every((end): end is string => end !== null)
      ? endings.sort().at(-1) ?? null : null;
    return {
      ...simulation, blanks: candidate.blanks, pieces: candidate.pieces, closedOperations, projectedCompletion,
      customerDue: considered[0]?.internal ? null : considered[0]?.due ?? null,
      operations: considered.map(task => ({ id: task.id, label: task.label })),
    };
  });
}
