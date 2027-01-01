import { readSharedFeed, readSharedLink } from "./shared-blank.repository";
import { sharedCapacity } from "../domain/shared-blank";
import { isPrecutUnitRule } from "../domain/material-configuration-proposal";
import { OPERATION_IDENTITY_SQL, OPERATION_IDENTITY_JOINS, phaseIdentity, type OperationIdentity } from "./operation-identity.sql";
import { frozenManualReworkSql } from "../domain/manual-rework";
import {assertMixedCutBatch, mixedBarStep, mixedCutCapacity, type MixedCut} from "../domain/mixed-bar-cut";
import { allowedAfterSortingTx, EXPLICIT_OPERATION_HOLD } from "./operation-nc-scope";
import { blankCoverage, blankShortfallMessage } from "../domain/blank-coverage";
import {physicalKits} from "../domain/assembly-output"
import {assemblySnapshotSql} from "./assembly-output.repository"
import { programmingPreparationCurrent, type ProgrammingPreparation } from "../domain/operation-programming";
import type {PoolClient} from "pg";
import { EMPTY_CUT_CANDIDATE_SQL } from "./empty-cut.sql";
import pool from "../../../config/database";
import {HttpError} from "../../../utils/httpError";
import {readMaterialTx} from "./of-material.repository";
import {materialWorkflowEnabled,readOfDossierTx,type DossierDb} from "./of-dossier.repository";
import {materialPropertiesFingerprint} from "../domain/of-material";
import {readMaterialReservationAvailabilityTx,type MaterialReservationAvailability} from './material-reservation-availability.repository';
import {assertOperationQuantityCeiling,canRecordBarSurplus,evaluateOperationReadiness,type OperationReadinessFacts} from "../domain/operation-readiness";
import {assertOperationalLotQualityEligibility} from "../../qualite/repository/quality-operational-gate.repository";
import {readOfComponentCoverageTx} from './of-component-coverage.repository';
import {readSubcontractFlows,readExternalTransfers,subcontractFlowInstalled} from '../../subcontract/subcontract-flow.repository';
import {readSupplierSubcontractAvailabilityTx,supplierSubcontractAvailabilityInstalled} from '../../subcontract/subcontract-supplier-availability.repository';
import {assertMaterialOriginLimit,missingPhysicalMaterial} from '../domain/of-material-policy';
import {assertUrgencyRecoveryStartTx} from './urgency-recovery-gate.repository';
import {readWipOpeningCheckpointsTx} from '../wip-opening/wip-opening-read.repository';
import { IMPORTED_INSPECTION_EVIDENCE_SQL } from './imported-inspection.sql';
import { SUBCONTRACT_FINISHED_STOCK } from "../../receptions/repository/receipt-subcontract-stock-evidence";
import { OPERATION_DEPENDENCY_EDGES, readOperationProgress } from "./of-operation-progress.sql";
import { barMachiningYield, physicalOperationTargets, physicalOutputForInput } from "../domain/physical-operation-quantities";
import { readSymmetricOfMemberTx } from "./symmetric-of-split.repository";

type OperationRow = OperationIdentity & {programme_ponctuel:string|null;unused_cut:boolean;source_operation:object|null;version_id:string|null;programming_preparation?:ProgrammingPreparation;id:string;kind:string|null;machine_id:string|null;machine_status:string|null;machine_unavailable:boolean;good:number;scrap:number;pending:number;rework:number;updated_at:string;program_required:boolean;program_ready:boolean;open_nc_ids:string[];assembly_entry_blocked:boolean;quality_blocked:boolean;inspection_missing:boolean;conversion_input_qty:number|null;conversion_output_qty:number|null};
type DependencyRow = {successor:string;predecessor:string;label:string;status:string;good:number;transferred:number;minimum:number|null;partial:boolean};

export async function usesOperationReadiness(tx:DossierDb,ofId:number){
  const installed=(await tx.query("SELECT to_regclass('public.of_dossier_validations') IS NOT NULL AS installed")).rows[0]?.installed===true;
  if(!installed)return false;
  if(await materialWorkflowEnabled(tx))return true;
  const guarded=(await tx.query<{guarded:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.of_dossier_validations WHERE of_id=$1)
    OR EXISTS(SELECT 1 FROM public.of_material_needs WHERE of_id=$1)
    OR EXISTS(SELECT 1 FROM public.ordres_fabrication o WHERE o.id=$1 AND ${assemblySnapshotSql("o")})
    OR EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=$1 AND op.status::text<>'CANCELLED'
      AND to_jsonb(op)->>'conversion_input_qty' IS NOT NULL AND (op.revision_id IS NULL OR EXISTS(
        SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'
      ))) AS guarded`,[ofId])).rows[0]?.guarded===true;
  if(guarded)return true;
  if(await readSymmetricOfMemberTx(tx,ofId))return true;
  // A cutover OF can have neither a native material need nor a prepared
  // dossier yet. Its append-only opening checkpoints still need the normal
  // readiness projection so operators see completed predecessors and do not
  // restart them. Check installation separately: old databases may not yet
  // carry the cutover tables.
  const wipInstalled=(await tx.query("SELECT to_regclass('public.data_cutover_wip_resumptions') IS NOT NULL AS installed")).rows[0]?.installed===true;
  return wipInstalled && (await tx.query<{resumed:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM public.data_cutover_wip_resumptions WHERE of_id=$1
  ) AS resumed`,[ofId])).rows[0]?.resumed===true;
}
// Internal, transaction-local observer. Never add procurement/lot evidence to
// the public readiness response, its version, or an OPERATION_NOT_READY error.
export type OperationInputEvidence = {
  operationId: string;
  observe: (evidence: {
    upstream: OperationReadinessFacts["predecessors"];
    route: { id: string; kind: string | null | undefined; conversion: { input: number; output: number } | null }[];
    dependencies: Pick<DependencyRow, "predecessor" | "successor" | "good">[];
    operations: Awaited<ReturnType<typeof readOfDossierTx>>["operations"];
    material: Pick<Awaited<ReturnType<typeof readMaterialTx>>, "debits" | "originPolicy" | "needs" | "previousNeeds" | "retainedNeeds">;
    external: Awaited<ReturnType<typeof readSubcontractFlows>>;
    transfers: Awaited<ReturnType<typeof readExternalTransfers>>;
    supplierTransfers: Awaited<ReturnType<typeof readSupplierSubcontractAvailabilityTx>>["transfers"];
  }) => void;
};

export async function readOperationReadinessTx(tx:DossierDb,ofId:number,material?:Awaited<ReturnType<typeof readMaterialTx>>,reservationAvailability?:MaterialReservationAvailability,evidence?:OperationInputEvidence){
  const dossier=await readOfDossierTx(tx,ofId);
  const symmetricMember = await readSymmetricOfMemberTx(tx, ofId);
  const finishingMember = symmetricMember?.member_role !== "COMMON" ? symmetricMember : null;
  const sharedLink = await readSharedLink(tx, ofId);
  const sharedFeed = sharedLink ? await readSharedFeed(tx,sharedLink) : null;
  const sharedValid = Boolean(sharedFeed?.source_current && sharedFeed.follower_current &&
    (sharedLink?.mode !== "SHARED_CYCLE" || sharedFeed.joint));
  const coverage=material??await readMaterialTx(tx,ofId);
  // Cutover checkpoints are opening facts, not operator declarations.  They
  // make an evidenced predecessor available without manufacturing a time log
  // or changing the native operation timestamps/statuses.
  const openingCheckpoints=await readWipOpeningCheckpointsTx(tx,ofId);
  const openingByOperation=new Map(openingCheckpoints.map(checkpoint=>[checkpoint.operationId,checkpoint]));
  const operations=(await tx.query<OperationRow>(`
    SELECT ${OPERATION_IDENTITY_SQL},op.programme_ponctuel,prep_source.value AS source_operation,o.piece_technique_version_id::text AS version_id,
      o.technical_preparation->'operation_programming'->(prep_source.value->>'id') AS programming_preparation,op.id::text,
      COALESCE(NULLIF(frozen.value->>'type_operation',''),source.type_operation::text) AS kind,op.machine_id::text,m.status::text AS machine_status,op.updated_at::text,
      ${EMPTY_CUT_CANDIDATE_SQL} AS unused_cut,
      (to_jsonb(op)->>'conversion_input_qty')::integer AS conversion_input_qty,
      (to_jsonb(op)->>'conversion_output_qty')::integer AS conversion_output_qty,
      (m.archived_at IS NOT NULL OR m.is_available IS FALSE OR EXISTS(SELECT 1 FROM public.production_maintenance_holds h WHERE h.machine_id=m.id AND h.resolved_at IS NULL) OR EXISTS(SELECT 1 FROM public.production_machine_unavailability u JOIN public.planning_events e ON e.id=u.planning_event_id WHERE u.machine_id=m.id AND u.archived_at IS NULL AND e.archived_at IS NULL AND e.status NOT IN ('DONE','CANCELLED') AND e.start_ts<=statement_timestamp() AND e.end_ts>statement_timestamp())) AS machine_unavailable,
      COALESCE(q.good,0)::float8 AS good,COALESCE(q.scrap,0)::float8 AS scrap,COALESCE(q.pending,0)::float8 AS pending,COALESCE(q.rework,0)::float8 AS rework,
       (frozen.value->>'type_operation' IN ('FRAISAGE','TOURNAGE','REPRISE')
         AND NOT (${frozenManualReworkSql("frozen.value")} AND op.machine_id IS NULL AND op.machine_family_code IS NULL)
         AND (COALESCE(programming.value->>'mode','')<>'NONE'
         OR length(btrim(COALESCE(programming.value->>'reason','')))<3)) AS program_required,
       (CASE programming.value->>'mode'
         WHEN 'NONE' THEN length(btrim(COALESCE(programming.value->>'reason','')))>=3
         WHEN 'EXISTING' THEN COALESCE(NULLIF(btrim(frozen.value->>'numero_programme'),''),NULLIF(btrim(programming.value->>'reference'),'')) IS NOT NULL
        WHEN 'TASK' THEN EXISTS(SELECT 1 FROM public.piece_version_programming_tasks pr
           WHERE pr.id::text=programming.value->>'task_id'
            AND pr.piece_technique_version_id=o.piece_technique_version_id AND (pr.of_id IS NULL OR pr.of_id=o.id)
            AND pr.status='DONE' AND NULLIF(btrim(pr.program_reference),'') IS NOT NULL)
         ELSE NULLIF(btrim(frozen.value->>'numero_programme'),'') IS NOT NULL END)
      AS program_ready,
      -- The stock entry guard also applies to an OF whose first operation
      -- is cutting. Surface the same conflict before creating a time log.
      (o.statut IN ('BROUILLON','PLANIFIE','EN_PAUSE')
       AND EXISTS(SELECT 1 FROM public.of_component_requirements r
         WHERE r.consuming_of_id=o.id AND r.status IN ('OPEN','BLOCKED'))
       AND NOT EXISTS(SELECT 1 FROM public.of_release_decisions d
         WHERE d.of_id=o.id AND d.decision='RELEASED' AND d.override)) AS assembly_entry_blocked,
      ARRAY(SELECT nc.id::text FROM public.non_conformity nc WHERE nc.of_id=o.id AND nc.status::text NOT IN ('CLOSED','CANCELLED')) AS open_nc_ids,
      (${EXPLICIT_OPERATION_HOLD}
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'preparation_evidence'->'documents','[]')) doc
          WHERE NOT EXISTS(SELECT 1 FROM public.ged_document_versions v WHERE v.id::text=doc->>'version_id' AND v.status='APPLICABLE'))
        OR (frozen.value->>'type_operation'='CONTROLE' AND NOT (${IMPORTED_INSPECTION_EVIDENCE_SQL}) AND NOT EXISTS(SELECT 1 FROM public.quality_control_plan p
           WHERE p.id::text=COALESCE(o.technical_snapshot->'preparation_evidence'->'quality_plan'->>'id',o.technical_preparation->'execution_quality'->'quality_plan'->>'id')
             AND p.piece_version_id=o.piece_technique_version_id AND p.status='PUBLISHED' AND p.archived_at IS NULL
             AND (p.effective_from IS NULL OR p.effective_from<=now()) AND (p.effective_to IS NULL OR p.effective_to>now())))) AS quality_blocked,
       (o.preparation_rules_version IS NOT NULL AND NOT (${IMPORTED_INSPECTION_EVIDENCE_SQL}) AND NOT EXISTS(SELECT 1 FROM public.of_self_inspection_sheets s
         WHERE s.id::text=o.technical_preparation->>'self_inspection_sheet_id' AND s.of_id=o.id AND s.state='READY'
           AND s.piece_technique_version_id=o.piece_technique_version_id AND (s.snapshot->'of'->>'quantite_lancee')::numeric=o.quantite_lancee)) AS inspection_missing
    FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id LEFT JOIN public.machines m ON m.id=op.machine_id
     ${OPERATION_IDENTITY_JOINS}
     LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE'
     LEFT JOIN LATERAL(SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) WHERE value->>'phase'=op.phase::text LIMIT 1) frozen ON true
     LEFT JOIN LATERAL(SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'preparation_evidence'->'operations','[]')) WHERE value->>'phase'=op.phase::text LIMIT 1) prep_source ON true
     CROSS JOIN LATERAL(SELECT COALESCE(o.technical_preparation->'execution_programming',o.technical_snapshot->'preparation_decisions'->'programming') AS value) programming
    LEFT JOIN public.production_operation_quantities q ON q.operation_id=op.id
    WHERE op.id=ANY($1::uuid[]) ORDER BY op.phase,op.id`,[dossier.operations.map(o=>o.id)])).rows;
  const dependencies=(await tx.query<DependencyRow>(`
    WITH route AS(SELECT id,lag(id) OVER(ORDER BY phase,id) AS predecessor FROM public.of_operations WHERE id=ANY($1::uuid[])),
    edges AS(${OPERATION_DEPENDENCY_EDGES})
    SELECT e.successor::text,e.predecessor::text,p.designation AS label,p.status::text,
      COALESCE((SELECT q.good FROM public.production_operation_quantities q WHERE q.operation_id=p.id),0)::float8 AS good,
      COALESCE((SELECT sum(b.released_quantity) FROM public.production_transfer_batches b WHERE b.operation_id=p.id AND b.successor_operation_id=e.successor),0)::float8 AS transferred,
      e.minimum::float8,(e.minimum IS NOT NULL OR EXISTS(SELECT 1 FROM public.of_material_needs n WHERE n.operation_id=p.id AND n.allow_partial AND n.superseded_at IS NULL)) AS partial
    FROM edges e JOIN public.of_operations p ON p.id=e.predecessor ORDER BY e.successor,p.phase,p.id`,[dossier.operations.map(o=>o.id)])).rows;
  const predecessorIds=[...new Set(dependencies.map(d=>d.predecessor))];
  const rowsById = new Map(operations.map(row => [row.id, row]));
  const physicalRoute = dossier.operations.filter(operation => operation.status !== "CANCELLED")
    .map(operation => {
      const row = rowsById.get(operation.id);
      return {
        id: operation.id, kind: row?.kind,
        conversion: row?.conversion_input_qty && row.conversion_output_qty
          ? { input: row.conversion_input_qty, output: row.conversion_output_qty }
          : null,
      };
    });
  const finishingQuantity = finishingMember?.released_quantity ?? dossier.quantity;
  const barYield = barMachiningYield(physicalRoute, coverage.needs, dependencies);
  const physicalTargets = physicalOperationTargets(physicalRoute, finishingQuantity, barYield);
  const physicalRouteIndex = new Map(physicalRoute.map((operation, index) => [operation.id, index]));
  const external=await readSubcontractFlows(tx,predecessorIds);
  const externalTransfers=await readExternalTransfers(tx,external);
  const openNcIds = operations[0]?.open_nc_ids ?? [];
  const sorted = await allowedAfterSortingTx(tx, ofId, openNcIds, externalTransfers, dependencies);
  const supplier=await readSupplierSubcontractAvailabilityTx(tx,predecessorIds);
  const mixedCuts=new Map<string,MixedCut>();
  // Explicit conversions already define the unit of the operation.
  if (!physicalRoute.some(op=>op.conversion)) {
    for (const cut of physicalRoute.filter(op=>op.kind==='DECOUPE')) {
      const step=mixedBarStep(coverage.needs.filter(n=>n.operationId===cut.id).map(n=>n.debitRule));
      if(step) mixedCuts.set(cut.id,{step,materials:[]});
    }
  }
  const materialFacts=new Map<string,OperationReadinessFacts['materials']>();
  const componentCoverage=operations.some(op=>op.kind==='ASSEMBLAGE')?await readOfComponentCoverageTx(tx,ofId,true):null;
  const componentMissing=componentCoverage!==null&&!componentCoverage.ready;
  const kits=componentCoverage ? physicalKits(componentCoverage) : null;
  const assemblyIndex=physicalRoute.findIndex(op=>rowsById.get(op.id)?.kind==='ASSEMBLAGE');
  const availableReservations=reservationAvailability??await readMaterialReservationAvailabilityTx(tx,coverage);
  const missingMaterial=missingPhysicalMaterial(coverage.needs.map(need=>({key:need.key,designation:need.designation,
    unit:need.unit,required:need.required,consumed:need.consumed,usableReserved:availableReservations.get(need.key)?.usable??0,
    blockers:[...need.blockers,...(availableReservations.get(need.key)?.blockers??[])]})));
  let originBlock:string|null=null;
  try{assertMaterialOriginLimit(coverage.originPolicy,[]);}catch(error){if(!(error instanceof HttpError))throw error;originBlock=error.message;}
  for(const need of coverage.needs){
    if(!need.operationId)continue;
    const available=availableReservations.get(need.key)!;
    const reasons=[...need.blockers,...available.blockers],usable=available.usable;
    const perBlank=need.debitRule ? need.debitRule.unitsPerBlank+need.debitRule.kerfPerBlank : 0;
    const mixedCut=mixedCuts.get(need.operationId);
    const rate=need.debitRule?.piecesPerBlank??1;
    const consumed=need.consumed-(need.consumptionAdjustment??0);
    const blanks=(amount:number)=>perBlank>0?Math.max(0,Math.floor(amount/perBlank+1e-9)):0;
    const capacity=mixedCut
      ? mixedCutCapacity(blanks(consumed)+blanks(usable),rate,mixedCut.step,finishingQuantity)
      : blanks(usable+consumed);
    mixedCut?.materials.push({key:need.key,label:need.designation,piecesPerBlank:rate,
      targetBlanks:Math.ceil(finishingQuantity/rate),consumedBlanks:blanks(consumed),availableBlanks:reasons.length?0:blanks(usable)});
    const entry={label:need.designation,availableBlanks:capacity,
      quantityUnit:!need.debitRule && !need.reviewed ? 'PENDING' as const : mixedCut ? 'PIECES' as const : undefined,
      allowPartial:need.allowPartial,shortfallAccepted:need.shortfallAccepted,blockers:[...new Set(reasons)]};
    materialFacts.set(need.operationId,[...(materialFacts.get(need.operationId)??[]),entry]);
  }
  // A shortage alone must not immobilise the pieces that the workshop
  // can physically produce. Specification, lots, origin and quality remain
  // blocking. The existing allow_partial option still governs transfers.
  const cutsWithStock=new Set([...materialFacts].filter(([id,materials])=>
    rowsById.get(id)?.kind==="DECOUPE" && materials.length>0 &&
    materials.every(m=>m.availableBlanks>=1 && !m.blockers.length)).map(([id])=>id))
  const strictMaterial=missingMaterial.filter(missing=>{
    const need=coverage.needs.find(need=>need.key===missing.key)
    return missing.blockers.length>0 || !need?.operationId || !cutsWithStock.has(need.operationId)
  })
  const statuses=['HORS_SERVICE','OUT_OF_SERVICE','MAINTENANCE','EN_MAINTENANCE','IN_MAINTENANCE','INDISPONIBLE'];
  // Carry explained scrap through consecutive phases without changing the nominal target.
  const scrapAdjustedTargets = new Map<string, number>();
  const results=dossier.operations.map(op=>{
    const row=rowsById.get(op.id);
    const targetQuantity = physicalTargets.get(op.id) ?? finishingQuantity;
    const routeIndex = physicalRouteIndex.get(op.id) ?? -1;
    const conversion = physicalRoute[routeIndex]?.conversion ?? (barYield?.successorId === op.id ? barYield.conversion : null);
    const predecessorGoods: {id:string; label:string; good:number}[] = [];
    const predecessorEdges = dependencies.filter(dependency => dependency.successor === op.id);
    const conversionBlocked = conversion !== null && (predecessorEdges.length !== 1
      || predecessorEdges[0]?.predecessor !== physicalRoute[routeIndex - 1]?.id);
    const opening=openingByOperation.get(op.id);
    const openingProcessed=(opening?.quantityGood??0)+(opening?.quantityScrap??0)+(opening?.quantityPendingControl??0);
    const noProgramming=row?.programming_preparation?.mode === "NOT_REQUIRED" && programmingPreparationCurrent(row.source_operation??{},row.version_id,row.programming_preparation);
    const facts:OperationReadinessFacts={id:op.id,label:op.label,phase:op.phase,status:op.status,targetQuantity,conversionBlocked,
      symmetricSplit: finishingMember ? {
        commonNumber: finishingMember.common_number, waiting: finishingMember.released_quantity === null,
        routeMatches: physicalRoute[0]?.id === finishingMember.operation_id && coverage.needs.length === 0,
        quantityCeiling: op.id === finishingMember.operation_id ? finishingMember.released_quantity ?? 0 : undefined,
      } : undefined,
      processedQuantity:Number(row?.good??0)+Number(row?.scrap??0)+Number(row?.pending??0)+Number(row?.rework??0)+openingProcessed,dossierComplete:dossier.status==='COMPLETE',executionStatus:dossier.executionStatus,
      planningConfirmationRequired:dossier.status==='COMPLETE' && dossier.executionStatus==='BROUILLON' && op.status!=='RUNNING',
      planned:op.planned||['RUNNING','DONE'].includes(op.status),machineBlocked:row?.machine_unavailable===true||statuses.includes(row?.machine_status??''),
      preparationMissing:coverage.needs.some(n=>!n.id||!n.operationId||!n.reviewed)||coverage.previousNeeds.length>0,
       programRequired:!noProgramming&&row?.program_required===true,programReady:noProgramming||row?.program_ready===true,qualityBlocked:!row||row.quality_blocked||(openNcIds.length>0&&!sorted.has(op.id)),inspectionMissing:row?.inspection_missing===true,
      componentCeiling:kits && assemblyIndex>=0 && routeIndex>=assemblyIndex ? kits.issued : undefined,
      componentIssue:row?.kind==='ASSEMBLAGE' && kits ? kits : undefined,
      componentsMissing:row?.assembly_entry_blocked===true||(row?.kind==='ASSEMBLAGE'&&componentMissing),materials:materialFacts.get(op.id)??[],
       permitCoveredBlanks: cutsWithStock.has(op.id),
      wholeOfMaterialBlockers:[...strictMaterial.map(n=>n.missing===0
        ? `${n.designation} · ${n.blockers.join(" ")}`
        : `${n.designation} : ${n.missing} ${n.unit??''} à couvrir physiquement.${n.blockers.length?' '+n.blockers.join(' '):''}`),...(originBlock?[originBlock]:[])],
      predecessors:predecessorEdges.map(d=>{
        const openingPredecessor=openingByOperation.get(d.predecessor);
        const openingGood=openingPredecessor?.quantityGood??0;
        const packages=external.filter(p=>p.operationId===d.predecessor);
        const supplierReturns=supplier.returns.filter(r=>r.operation_id===d.predecessor);
        if(supplierReturns.length||operations.some(source=>source.id===d.predecessor&&source.kind==='SOUS_TRAITANCE')){
          const good=packages.reduce((n,p)=>n+p.released,0)+supplierReturns.reduce((n,r)=>n+r.effective,0)+openingGood;
          // A completed cutover checkpoint is the evidenced arrival of this
          // physical cohort at the next phase. It is displayed as available
          // transfer only; no historical transfer batch is manufactured.
          const transferred=[...externalTransfers,...supplier.transfers]
            .filter(b=>b.operation_id===d.predecessor&&b.successor_operation_id===op.id)
            .reduce((n,b)=>n+b.effective,0)+openingGood;
          predecessorGoods.push({id:d.predecessor,label:d.label,good});
          return {id:d.predecessor,label:d.label,done:good>=(physicalTargets.get(d.predecessor)??finishingQuantity),good:physicalOutputForInput(good,conversion),
            transferred:physicalOutputForInput(transferred,conversion),
            partial:d.minimum!==null,minimum:d.minimum??1,requireTransfer:true,origin:openingPredecessor?'CUTOVER_OPENING' as const:undefined};
        }
        const good=d.good+openingGood;
        predecessorGoods.push({id:d.predecessor,label:d.label,good});
        const done=d.status==='DONE'||openingPredecessor?.status==='COMPLETED';
        const materialPredecessor=coverage.needs.some(need=>need.operationId===d.predecessor&&need.debitRule?.form!=='UNIT');
        const transferred=conversion&&done&&!materialPredecessor ? good : Math.min(good,d.transferred+openingGood);
        const upstream = rowsById.get(d.predecessor);
        const nominal = physicalTargets.get(d.predecessor) ?? finishingQuantity;
        const expected = scrapAdjustedTargets.get(d.predecessor) ?? nominal;
        const scrap = Number(upstream?.scrap ?? 0) + (openingPredecessor?.quantityScrap ?? 0);
        const output = physicalOutputForInput(good,conversion);
        const accountedForByScrap = done && good > 0 && good < nominal && good + scrap >= expected
          && (!conversion || transferred >= good);
        if (accountedForByScrap && predecessorEdges.length === 1) scrapAdjustedTargets.set(op.id, Math.min(output,targetQuantity));
        return {id:d.predecessor,label:d.label,done,good:output,accountedForByScrap,transferred:physicalOutputForInput(transferred,conversion),partial:d.partial,minimum:d.minimum??1,requireTransfer:conversion?'conversion' as const:undefined,origin:openingPredecessor?'CUTOVER_OPENING' as const:undefined};
      })};
    const firstMachining=operations.find(o=>['TOURNAGE','FRAISAGE','REPRISE'].includes(o.kind??''));
    const operationNeeds=coverage.needs.filter(n=>n.operationId===op.id);
    const precutUnits = operationNeeds.length > 0 && operationNeeds.every(n =>
      n.precutOperationId === op.id && n.reviewed && isPrecutUnitRule(n.debitRule));
    const mixedCut=mixedCuts.get(op.id);
    const potential = barYield?.cutId === op.id || (!mixedCut && row?.kind === 'DECOUPE' && firstMachining?.kind === 'TOURNAGE'
      && !physicalRoute.some(stage => stage.conversion !== null) && operationNeeds.some(n => n.debitRule?.form === 'BAR'));
    const quantityKind = potential ? 'POTENTIAL' as const : 'ACTUAL' as const;
    const barSurplusAllowed=!mixedCut&&row?.kind==='DECOUPE'&&operationNeeds.length>0
      &&operationNeeds.every(n=>n.debitRule?.form==='BAR'&&n.unit?.trim().toLowerCase()==='mm')
      &&dependencies.some(edge=>edge.predecessor===op.id&&dossier.operations.some(next=>next.id===edge.successor&&next.phase>op.phase&&next.status!=='CANCELLED'));
    // Until the operator confirms the rule, the order quantity still denotes
    // finished pieces. The PT estimate is display-only, never usable stock.
    const pendingRule = row?.kind === "DECOUPE" && op.status === "TODO" && facts.processedQuantity === 0
      && !physicalRoute.some(stage=>stage.conversion) && operationNeeds.some(n=>!n.debitRule && !n.reviewed);
    const proposedYield = pendingRule ? barMachiningYield(physicalRoute, operationNeeds.map(n => ({
      operationId: n.operationId, debitRule: n.debitRule ??
        (n.configurationProposal?.operationId === n.operationId ? n.configurationProposal.debitRule : null)
    })), dependencies) : null;
    const estimate = proposedYield && proposedYield.cutId === op.id
      ? { piecesPerBlank: proposedYield.conversion.output, blanks: Math.ceil(finishingQuantity / proposedYield.conversion.output) }
      : null;
    if (sharedLink) {
      const rule = sharedLink.shared_blank;
      if (!sharedValid || (ofId === sharedLink.additional_of_id &&
        (physicalRoute[0]?.id !== sharedFeed?.follower || coverage.needs.length || physicalRoute.some(o=>o.conversion)))) {
        facts.sharedBlankBlocked = sharedLink.additional_number;
      } else if (ofId === sharedLink.additional_of_id && op.id === sharedFeed?.follower) {
        const label = "Découpe de " + sharedLink.base_number;
        const supplied = sharedCapacity(rule, sharedFeed.source_good, sharedFeed.released);
        predecessorGoods.push({id:rule.source_cut,label,good:sharedFeed.source_good});
        facts.predecessors.push({id:rule.source_cut,label,done:sharedFeed.source_done,
          good:sharedCapacity(rule, sharedFeed.source_good, sharedFeed.source_good),
          transferred:supplied,partial:true,minimum:1,requireTransfer:"conversion"});
      }
    }
    const readiness = evaluateOperationReadiness(facts);
    if (evidence?.operationId === op.id) evidence.observe({
      upstream: facts.predecessors, dependencies, operations: dossier.operations,
      route: physicalRoute.map(stage => barYield?.successorId === stage.id ? { ...stage, conversion: barYield.conversion } : stage),
      material: { debits: coverage.debits, originPolicy: coverage.originPolicy, needs: coverage.needs,
        previousNeeds: coverage.previousNeeds, retainedNeeds: coverage.retainedNeeds },
      external, transfers: externalTransfers, supplierTransfers: supplier.transfers,
    });
    const blanks=row?.kind==="DECOUPE" ? blankCoverage({
      route:physicalRoute,cutId:op.id,targetBlanks:targetQuantity,finishedQuantity:finishingQuantity,
      good:Number(row.good??0)+(opening?.quantityGood??0),processed:facts.processedQuantity,
      reservedAndConsumedBlanks:facts.materials.map(m=>m.blockers.length?0:m.availableBlanks),
      cutClosed:op.status==="DONE",barYield,mixedCut
    }) : null
    if(blanks?.missingPieces && !blanks.cutClosed && readiness.canStart)
      readiness.warnings.push({code:"BLANK_SHORTFALL",message:blankShortfallMessage(blanks),
        action:"Compléter l’approvisionnement",target:"matiere"})
    const canReopenEmpty = Boolean(row?.unused_cut && !opening && op.status === 'DONE' && !facts.processedQuantity
      && ['EN_COURS','EN_PAUSE'].includes(dossier.executionStatus)
      && readiness.blockers.every(b => b.code === 'OPERATION_UNAVAILABLE'));
    return {...readiness,...phaseIdentity(row),programme_ponctuel:row?.programme_ponctuel??null,
      ...(scrapAdjustedTargets.has(op.id) && targetQuantity > scrapAdjustedTargets.get(op.id)!
        ? {upstreamScrapGap: targetQuantity - scrapAdjustedTargets.get(op.id)!} : {}),
      predecessorGoods,predecessorGoodQuantity: predecessorGoods.length===1 ? predecessorGoods[0].good : null,
      ...(blanks?{blanks:pendingRule ? {...blanks,pendingRule:true,estimate} : blanks}:{}),canReopenEmpty,cuttingOperation:row?.kind==='DECOUPE',machineId:row?.machine_id??null,materialOperation:operationNeeds.some(n=>n.debitRule?.form!=='UNIT'||n.consumed<n.required),
      ...(precutUnits ? { precutUnits: true as const } : {}),
      ...(barYield?.cutId === op.id ? {piecesPerBlank: barYield.conversion.output} : {}),
      assemblyOperation:row?.kind==='ASSEMBLAGE',...(kits?{assemblyIssued:kits.issued}:{}),quantityKind,barSurplusAllowed,
      ...(opening?{openingCheckpoint:{...opening}}:{}),
      successors:dependencies.filter(d=>d.predecessor===op.id).flatMap(d=>{const next=dossier.operations.find(o=>o.id===d.successor);return next?[{id:next.id,label:next.label,minimum:d.minimum??1}]:[]})};
  });
  return {enabled:true as const,ofId,number:dossier.number,missingMaterial,originPolicy:coverage.originPolicy,version:materialPropertiesFingerprint({coverage:coverage.version,operations,dependencies,external,...(supplier.returns.length?{supplier}:{}),...(sharedLink?{sharedLink,sharedFeed}:{}),...(finishingMember?{finishingMember}:{}),componentCoverageVersion:componentCoverage?.version??null,materialAvailability:[...availableReservations].map(([key,a])=>[key,a.usable,a.blockers]),results}),operations:results};
}

export async function getOperationReadiness(ofId:number){
  const tx=await pool.connect();
  try{
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const readiness=await usesOperationReadiness(tx,ofId)?await readOperationReadinessTx(tx,ofId):{enabled:false as const};
    const operation_progress=await readOperationProgress(tx,ofId);
    await tx.query('COMMIT');
    return {...readiness,operation_progress};
  }
  catch(error){await tx.query('ROLLBACK');throw error;}finally{tx.release();}
}

/** Called before OF/pointage locks. The canonical gate rechecks quality under
 * lot locks so a concurrent quarantine cannot race a successful start. */
export async function assertMaterialOperationStartTx(tx:PoolClient,ofId:number,operationId:string|null|undefined,expectedVersion?:string,machineId?:string|null,acknowledgedWarnings?:string[],reopenEmpty=false,evidence?:OperationInputEvidence,
  station?: { operatorId: number; sessionId: string | null; workstation: string | null; expected?: string }){
  if(!await usesOperationReadiness(tx,ofId))return null;
  await tx.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');
  await assertUrgencyRecoveryStartTx(tx,ofId);
  await tx.query('SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE',[ofId]);
  if(!operationId)throw new HttpError(409,'OPERATION_REQUIRED','Choisissez l’opération à démarrer dans le dossier OF.');
  const reservations=(await tx.query<{lot_id:string}>(`SELECT DISTINCT r.lot_id::text FROM public.stock_reservations r
    LEFT JOIN public.v_of_material_need_destinations destination ON destination.source_need_id=r.material_need_id
    LEFT JOIN public.of_material_needs n ON n.id=destination.target_need_id
    LEFT JOIN public.of_component_requirements c ON c.id=r.of_component_requirement_id
    WHERE r.status='ACTIVE' AND r.lot_id IS NOT NULL AND(r.expires_at IS NULL OR r.expires_at>now()) AND
      ((n.of_id=$1) OR(r.of_id=$1 AND r.material_need_id IS NULL AND r.of_component_requirement_id IS NULL
        AND EXISTS(SELECT 1 FROM public.articles_matiere a WHERE a.article_id=r.article_id))
        OR(c.consuming_of_id=$1 AND EXISTS(SELECT 1 FROM public.of_operations op
        JOIN public.ordres_fabrication o ON o.id=op.of_id CROSS JOIN LATERAL jsonb_array_elements(o.technical_snapshot->'operations') f
        WHERE op.id=$2::uuid AND f->>'phase'=op.phase::text AND f->>'type_operation'='ASSEMBLAGE'))) ORDER BY 1`,[ofId,operationId])).rows;
  for(const r of reservations)await assertOperationalLotQualityEligibility({client:tx,lotId:r.lot_id,qty:0,purpose:'RESERVE'});
  const externalLots=new Set<string>();
  if(await subcontractFlowInstalled(tx)){
    const rows=(await tx.query<{id:string}>(`SELECT DISTINCT e.lot_id::text AS id
      FROM public.subcontract_work_package_ledger e JOIN public.subcontract_work_packages p ON p.id=e.package_id
      JOIN public.of_operations op ON op.id=p.of_operation_id WHERE op.of_id=$1 AND e.event_type='RETURN' ORDER BY 1`,[ofId])).rows;
    for(const lot of rows)externalLots.add(lot.id);
  }
  if(await supplierSubcontractAvailabilityInstalled(tx)){
    const rows=(await tx.query<{id:string}>(`SELECT DISTINCT p.lot_id::text AS id
      FROM public.subcontract_supplier_receipt_proofs p JOIN public.of_operations op ON op.id=p.operation_id
      WHERE op.of_id=$1`,[ofId])).rows;
    for(const lot of rows)externalLots.add(lot.id);
  }
  for(const id of [...externalLots].sort())await tx.query('SELECT id FROM public.lots WHERE id=$1::uuid FOR UPDATE',[id]);
  // SETUP changes the segment and the operation status. Only a strictly
  // identical upstream transfer can keep its acknowledgement for PRODUCTION.
  let inputs: Pick<Parameters<OperationInputEvidence["observe"]>[0], "upstream" | "route"> | undefined;
  const current=await readOperationReadinessTx(tx,ofId,undefined,undefined, station ? {
    operationId, observe: facts => {
      inputs = { upstream: facts.upstream, route: facts.route.map(({ id, kind, conversion }) => ({ id, kind, conversion })) };
      evidence?.observe(facts);
    },
  } : evidence);
  if(expectedVersion&&expectedVersion!==current.version)throw new HttpError(409,'OPERATION_READINESS_CHANGED','La matière, le programme ou le planning a changé. Relisez les disponibilités avant de démarrer.');
  const operation=current.operations.find(o=>o.id===operationId);
  if(!operation)throw new HttpError(404,'OF_OPERATION_NOT_FOUND','Opération introuvable dans cet OF.');
  if(machineId&&machineId!==operation.machineId)throw new HttpError(409,'OPERATION_RESOURCE_CHANGED','Cette machine ne correspond pas à l’affectation de l’opération. Faites valider sa réaffectation dans le planning.');
  if (reopenEmpty && (!expectedVersion || !operation.canReopenEmpty))
    throw new HttpError(409,'OPERATION_REOPEN_UNAVAILABLE','Cette découpe ne peut plus être reprise. Actualisez le dossier et vérifiez les déclarations et les opérations suivantes.');
  if(!operation.canStart && !reopenEmpty)throw new HttpError(409,'OPERATION_NOT_READY','Cette opération ne peut pas encore démarrer.',{operation});
  const partialVersion = station && inputs && !operation.cuttingOperation && operation.warnings.length &&
    operation.warnings.every(w => w.code.startsWith("PREDECESSOR_PARTIAL:"))
    ? materialPropertiesFingerprint({
        ofId, operationId, machineId: operation.machineId, requestedMachine: machineId ?? null,
        operatorId: station.operatorId, sessionId: station.sessionId, workstation: station.workstation, inputs,
        target: operation.targetQuantity, available: operation.availableQuantity, processed: operation.processedQuantity,
        declarable: operation.declarableQuantity, warnings: operation.warnings,
      }) : undefined;
  const stale = station?.expected && station.expected !== partialVersion;
  if(operation.warnings.some(w => stale ||
    ((acknowledgedWarnings !== undefined || w.code === "BLANK_SHORTFALL") && !acknowledgedWarnings?.includes(w.code))))
    throw new HttpError(409,"OPERATION_WARNINGS_REQUIRED","Vérifiez les quantités disponibles avant de démarrer.",{
      operation, ...(partialVersion ? {partial_warning_version: partialVersion} : {}),
    });
  return {version:current.version,operation,acknowledgedWarnings:acknowledgedWarnings??[],reopenEmpty};
}

/** Lock before execution context, including for offline replay. Recording actual
 * work is distinct from starting again: a later incident must remain reportable. */
export async function lockMaterialExecutionTx(tx:PoolClient,ofId:number){
  const enabled=await usesOperationReadiness(tx,ofId);
  if(enabled){
    await tx.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');
    await tx.query('SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE',[ofId]);
  }
  return enabled;
}

export async function assertMaterialQuantityTx(tx:DossierDb,ofId:number,operationId:string|null,delta:{qty_good:number;qty_scrap:number;qty_pending_control:number;qty_rework:number},trackedBarSurplus=false){
  if(!operationId)throw new HttpError(409,'OPERATION_REQUIRED','Choisissez l’opération concernée par cette déclaration.');
  const current=await readOperationReadinessTx(tx,ofId);
  const operation=current.operations.find(o=>o.id===operationId);
  if(!operation)throw new HttpError(404,'OF_OPERATION_NOT_FOUND','Opération introuvable dans cet OF.');
  if(trackedBarSurplus&&(!canRecordBarSurplus(operation)||delta.qty_pending_control!==0||delta.qty_rework!==0))
    throw new HttpError(409,'MATERIAL_BAR_SURPLUS_NOT_ALLOWED','Le surplus est réservé au débit physique de barres sur une découpe intermédiaire en cours.');
  const coverage=await readMaterialTx(tx,ofId);
  const needs=coverage.needs.filter(n=>n.operationId===operationId);
  const mixedCut=operation.blanks?.mixedCut;
  if (mixedCut) assertMixedCutBatch(mixedCut.step,delta.qty_good+delta.qty_scrap+delta.qty_pending_control+delta.qty_rework,operation.remainingQuantity);
  const consumedAvailable=needs.length?Math.max(0,Math.min(...needs.map(n=>{
    const perBlank=n.debitRule?n.debitRule.unitsPerBlank+n.debitRule.kerfPerBlank:0;
    const used=perBlank>0?Math.floor((n.consumed-(n.consumptionAdjustment??0))/perBlank+1e-9):0;
    return (mixedCut?mixedCutCapacity(used,n.debitRule?.piecesPerBlank??1,mixedCut.step,operation.targetQuantity):used)-operation.processedQuantity;
  }))):null;
  const state=(await tx.query<{status:string}>('SELECT statut::text AS status FROM public.ordres_fabrication WHERE id=$1',[ofId])).rows[0];
  assertOperationQuantityCeiling({executionStatus:state?.status??'',operationStatus:operation.status,
    available:trackedBarSurplus
      ? (operation.quantityKind==='POTENTIAL' ? delta.qty_good+delta.qty_scrap : operation.maximumActualRemaining)
      : operation.declarableQuantity,consumedAvailable,
    good:delta.qty_good,scrap:delta.qty_scrap,pending:delta.qty_pending_control,rework:delta.qty_rework});
  return {operation,version:current.version};
}

/** OF output is the final routing operation. Intermediate pieces stay WIP. */
export async function syncMaterialOfQuantitiesTx(tx:DossierDb,ofId:number,actorId:number){
  await tx.query(`WITH active AS(SELECT op.id,op.phase,
      (to_jsonb(op)->>'conversion_input_qty')::integer AS conversion_input_qty,
      (to_jsonb(op)->>'conversion_output_qty')::integer AS conversion_output_qty
      FROM public.of_operations op WHERE op.of_id=$1 AND
      op.status::text<>'CANCELLED' AND
      (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))),
    final AS(SELECT id FROM active ORDER BY phase DESC,id DESC LIMIT 1),
    finished_unit AS(SELECT COALESCE(max(phase) FILTER(WHERE conversion_input_qty<>conversion_output_qty),0) AS first_phase FROM active),
    totals AS(SELECT COALESCE((SELECT q.good FROM public.production_operation_quantities q JOIN final f ON f.id=q.operation_id),
        (SELECT sum(r.qty_ok) FROM public.of_receipts r JOIN public.stock_movements m ON m.id=r.stock_movement_id AND m.status='POSTED'
         WHERE r.of_id=$1 AND EXISTS(SELECT 1 FROM public.reception_processing_events e JOIN final f ON f.id::text=e.details->>'operationId'
           WHERE e.event_type=$3 AND e.details->>'productionReceiptId'=r.id::text)),0) AS good,
      COALESCE(sum(d.qty_scrap) FILTER(WHERE a.phase>=finished_unit.first_phase AND NOT EXISTS (
        SELECT 1 FROM public.production_material_debits debit
        JOIN public.production_material_debit_sources src ON src.debit_id=COALESCE(debit.compensates_id,debit.id)
        JOIN public.of_material_needs need ON need.id=src.need_id
        WHERE debit.declaration_id=d.id AND debit.quantity_kind='POTENTIAL'
          AND need.debit_rule->>'form'='BAR' AND (need.debit_rule->>'piecesPerBlank')::numeric>1
      )),0) AS scrap
      FROM public.production_quantity_declarations d JOIN active a ON a.id=d.operation_id CROSS JOIN finished_unit)
    UPDATE public.ordres_fabrication o SET quantite_bonne=totals.good,quantite_rebut=totals.scrap,updated_at=now(),updated_by=$2 FROM totals WHERE o.id=$1`,[ofId,actorId,SUBCONTRACT_FINISHED_STOCK]);
}
