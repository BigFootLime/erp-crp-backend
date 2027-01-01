import {effectivePreparationVersionSql} from '../../production/repository/effective-preparation-version.sql';
import {mixedBarStep} from '../../production/domain/mixed-bar-cut';
import {collectMaterialDelay, type MaterialSignals} from '../domain/material-delay';
import {materialForecastAvailability} from '../domain/material-forecast';
import type { SnapshotCoverage } from './planning-coverage.repository';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { CentralTask } from '../types/planning-central.types';
import { projectableExternalOrders, promiseEnd } from '../domain/external-schedule';

const civilDate=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value,'Date invalide.');
export const supplyEntrySchema=z.object({key:z.string().min(1).max(200),due:civilDate.nullable(),supplierId:z.string().uuid().nullable(),catalogueId:z.string().uuid().nullable()}).strict();
const savedEntrySchema=supplyEntrySchema.extend({kind:z.enum(['MATIERE','PRESTATION']),sourceRef:z.string().uuid(),operationId:z.string().uuid().nullable(),label:z.string(),missing:z.number().nonnegative(),orders:z.array(z.object({id:z.string(),code:z.string()})),actions:z.array(z.string())});
const stateSchema=z.object({technicalHash:z.string().nullable(),technicalVersion:z.string().nullable(),revisionId:z.string().nullable(),entries:z.array(savedEntrySchema).max(300)});
export type PlanningSupplyState=z.infer<typeof stateSchema>;
export async function readPlanningSupplyStates(tx:Pick<PoolClient,'query'>,ofIds:number[]) {
 const result=new Map<number,PlanningSupplyState>();if(!ofIds.length)return result;
 const {rows}=await tx.query<{id:string;hash:string|null;version:string|null;revision:string|null;state:unknown}>(`SELECT o.id::text,o.technical_snapshot_sha256 AS hash,${effectivePreparationVersionSql("o")}::text AS version,
  (SELECT r.id::text FROM public.of_revisions r WHERE r.of_id=o.id AND r.statut='ACTIVE') AS revision,
  o.technical_preparation->'planning_supply' AS state FROM public.ordres_fabrication o WHERE o.id=ANY($1::bigint[])`,[ofIds]);
 for(const row of rows){const parsed=stateSchema.safeParse(row.state);if(parsed.success&&parsed.data.technicalHash===row.hash&&parsed.data.technicalVersion===row.version&&parsed.data.revisionId===row.revision)result.set(Number(row.id),parsed.data);}
 return result;
}
/** Refresh assumptions against the canonical material/AR/receipt ledgers on every calculation. */
export async function hydratePlanningSupply(tx:Pick<PoolClient,'query'>,tasks:CentralTask[],signals?:MaterialSignals,projection?:SnapshotCoverage) {
 const byOf = new Map<number, CentralTask[]>();
 for (const task of tasks) if (task.ofId) {
   const group = byOf.get(task.ofId);
   if (group) group.push(task);
   else byOf.set(task.ofId, [task]);
 }
 const states = await readPlanningSupplyStates(tx, [...byOf.keys()]);
 const mixed = new Map<number, { operationIds: string[]; firstGroups: MaterialSignals }>();
 const {readMaterialCoverageByOrderTx}=await import('../../production/repository/of-material.repository');
 const {readMaterialReservationAvailabilityTx}=await import('../../production/repository/material-reservation-availability.repository');
 const {projectMaterialCoverage}=await import('../domain/planning-material-coverage');
 const {provisionalMaterialAvailability}=await import('../domain/procurement-forecast');
 const now=projection?.now ?? new Date().toISOString();
 const relevant = [...byOf].filter(([, group]) => group.some(t => t.source === 'OPERATION' || t.external));
 for await (const material of readMaterialCoverageByOrderTx(tx, relevant.map(([id]) => id))) {
  const ofId = material.ofId;
  const ofTasks = byOf.get(ofId)!;
  const state=states.get(ofId);
  const internal=ofTasks.filter(t=>t.source==='OPERATION'&&!t.external).sort((a,b)=>(a.phase??0)-(b.phase??0));
  const sourceVersion = JSON.stringify([state ?? null, material.version]);
  for (const task of ofTasks) task.version = createHash('sha256').update(task.version + sourceVersion).digest('hex');
  // The read view includes historical bookings, including older closed orders
  // with an unfinished routing. They are not candidates for a supply delay.
  if (signals && ['TERMINE', 'CLOTURE', 'ANNULE'].includes(material.executionStatus)) continue;
  const finished = signals ? new Set(material.operations
    .filter(op => op.status === 'DONE' || op.status === 'CANCELLED').map(op => op.id)) : null;
  const availability=await readMaterialReservationAvailabilityTx(tx,material);
  const coverage=projectMaterialCoverage(material,ofTasks,availability,now);
  projection?.byOrder.set(ofId, coverage);
  const firstGroups: MaterialSignals = new Map();
  for(const need of material.needs){
   if (need.operationId && finished?.has(need.operationId)) continue;
   const demand=coverage.demands.find(d=>d.coverage?.sourceRef===need.key)?.coverage;
   const saved=state?.entries.find(e=>e.kind==='MATIERE'&&e.sourceRef===need.key);
   if(!demand)continue;
   const checked=signals ? collectMaterialDelay(signals,need,demand,coverage,now) : undefined;
   if (checked && need.operationId && material.needs.length > 1) {
    const step = mixedBarStep(material.needs.filter(n => n.operationId === need.operationId).map(n => n.debitRule ?? null));
    if (step) {
      const blanks = Math.ceil(step / (need.debitRule?.piecesPerBlank ?? 1));
      collectMaterialDelay(firstGroups, need, demand, coverage, now, blanks);
    }
   }
   const task=internal.find(t=>t.operationId===need.operationId)??
     (signals&&need.operationId ? undefined : internal.find(t=>t.operationId===saved?.operationId)??internal[0]);
   if(!task)continue;
   const shortage=Math.max(0,need.required-need.consumed-demand.usableReserved);
   if(shortage<=0)continue;
   const announced=materialForecastAvailability({now,required:need.required,consumed:need.consumed,reserved:demand.usableReserved,blocked:need.receivedBlocked,preparation:[],promises:need.promises.filter(p=>['ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE','RECUE','CLOTUREE'].includes(p.statut)&&p.article_id===need.articleId&&p.unite===need.unit&&(p.destination_id??null)===need.destinationId&&(p.owner_client_id??null)===need.requirements.ownerClientId).map(p=>({quantity:Math.max(0,p.assigned-p.received),date:p.due}))});
   const confirmed=checked===undefined ? demand.availableAt??announced.date : checked;
   const estimate = provisionalMaterialAvailability({
     now, plannedDay: saved?.due ?? null, missing: shortage,
     catalogueDays: need.supplyMode === 'PURCHASE' ? need.catalog?.delai_jours : null,
     orders: need.promises.filter(p => need.supplyMode === 'PURCHASE' && p.article_id === need.articleId
       && p.unite === need.unit && (p.destination_id ?? null) === need.destinationId
       && (p.owner_client_id ?? null) === need.requirements.ownerClientId)
       .map(p => ({anchor:p.ordered_at,days:p.lead_days,remaining:p.assigned-p.received})),
   });
   const ready=confirmed??estimate.date;
   if(!task.earliestStart||Date.parse(ready)>Date.parse(task.earliestStart))task.earliestStart=ready;
   task.procurementWarnings=[...(task.procurementWarnings??[]),confirmed
    ? `${need.designation} : disponibilité annoncée par le fournisseur le ${confirmed.slice(0,10)}. Réception et libération requises avant démarrage.`
    : `${need.designation} : approvisionnement prévisionnel, ${estimate.reason}, minimum 24 h après le brouillon. À confirmer par l’AR fournisseur et la réception.`];
  }
  if ([...firstGroups].some(([id, value]) => value.firstAt !== signals?.get(id)?.firstAt)) {
    mixed.set(ofId, { operationIds: material.operations.filter(op => op.status !== 'CANCELLED').map(op => op.id), firstGroups });
  }
  for(const task of ofTasks.filter(t=>t.external&&t.commitment!=='DONE')){
   const entry=state?.entries.find(e=>e.kind==='PRESTATION'&&e.operationId===task.operationId);
   if(entry?.due)task.external!.plannedReturnAt=promiseEnd(entry.due,'Europe/Paris');
   const external=task.external!;
   const projected=projectableExternalOrders(external);
   const confirmed=projected.reduce((sum,p)=>sum+(p.promisedDate || (p.returned>=p.planned&&p.released>=p.planned)?p.planned:0),0)>=task.quantity
     && projected.every(p=>p.promisedDate || (p.returned>=p.planned&&p.released>=p.planned));
   if(!confirmed){
     external.forecastLeadDays ??= 7;
     const days=external.forecastLeadDays;
     const unit=external.forecastLeadBasis==='WORKING' ? (days===1?'jour ouvré':'jours ouvrés')
       : (days===1?'jour calendaire':'jours calendaires');
     const reason=external.plannedReturnAt ? 'Date de retour prévue dans le planning'
       : external.forecastLeadBasis ? 'Fiche article · '+days+' '+unit
       : 'Estimation provisoire de 7 jours calendaires';
     task.procurementWarnings=[...(task.procurementWarnings??[]),task.label+" · "+reason+". Confirmez le retour avec le fournisseur."];
   }
  }
 }
 // Match operation readiness. A route with an explicit conversion keeps its own
 // unit. Check just the relevant active operations, once for the whole page.
 if (signals && mixed.size) {
   const ids = [...mixed.values()].flatMap(row => row.operationIds);
   const { rows } = await tx.query<{ id: number }>(`
     SELECT DISTINCT op.of_id::int AS id FROM public.of_operations op
     WHERE op.id = ANY($1::uuid[]) AND op.status::text <> 'CANCELLED'
       AND (to_jsonb(op)->>'conversion_input_qty')::integer > 0
       AND (to_jsonb(op)->>'conversion_output_qty')::integer > 0`, [ids]);
   const converted = new Set(rows.map(row => row.id));
   for (const [ofId, { firstGroups }] of mixed) if (!converted.has(ofId)) {
     for (const [id, grouped] of firstGroups) {
       const signal = signals.get(id);
       if (signal && signal.firstAt && grouped.firstAt && grouped.firstAt > signal.firstAt)
         signal.firstAt = grouped.firstAt;
     }
   }
 }
}
