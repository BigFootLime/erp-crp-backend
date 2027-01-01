import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import {
  readSubcontractFlows,
  readExternalTransfers,
  subcontractFlowInstalled,
} from "../../subcontract/subcontract-flow.repository";
import type {
  CentralTask,
  Dependency,
  Resource,
} from "../types/planning-central.types";
import { expandCalendar } from "../domain/central-calendar";
import { externalCompletion, projectableExternalOrders } from "../domain/external-schedule";
import { readExternalPreparationsTx } from '../../subcontract/subcontract-planning-preparation.repository';
import {readSubcontractForecastPredecessorsTx} from '../../commande-fournisseur/repository/subcontract-purchase.repository';
import {provisionalServiceQuantity} from '../domain/procurement-forecast';
import { readAcknowledgedServicesTx, readSupplierMaterialOrdersTx } from "./planning-supplier-material.repository";
import { readSupplierSubcontractAvailabilityTx } from "../../subcontract/subcontract-supplier-availability.repository";

export async function hydrateExternalPlanning(
  tx: Pick<PoolClient, "query">,
  tasks: CentralTask[],
  resources: Resource[],
  dependencies: Dependency[],
  from: string,
  to: string,
) {
  const external = tasks.filter((t) => t.view === "external" && t.operationId);
  if (!external.length) return;
  if (!(await subcontractFlowInstalled(tx))) {
    for (const task of external) {
      task.blockers.push("Raccordement sous-traitance à installer.");
      task.earliestStart = null;
    }
    return;
  }
  const flows = await readSubcontractFlows(
    tx,
    external.map((t) => t.operationId!),
  );
  const operationIds = external.map(t=>t.operationId!);
  const prepared = await readExternalPreparationsTx(tx,operationIds);
  const sentOrders = await readSupplierMaterialOrdersTx(tx,operationIds);
  const acknowledged = await readAcknowledgedServicesTx(tx, operationIds);
  const supplierAvailability = await readSupplierSubcontractAvailabilityTx(tx,operationIds);
  const supplierOrders = sentOrders.map(order=>{
    const lots = supplierAvailability.returns.filter(lot=>lot.operation_id===order.operationId && lot.order_line_id===order.orderLineId);
    return {...order,returned:Math.min(order.planned,lots.reduce((sum,lot)=>sum+lot.quantity,0)),
      released:Math.min(order.planned,lots.reduce((sum,lot)=>sum+lot.effective,0)),
      lastReturnAt:lots.filter(lot=>lot.effective>0).map(lot=>new Date(lot.created_at).toISOString()).sort().at(-1) ?? null};
  });
  const suppliers = [...new Set([...flows.map((p) => p.supplierId),...acknowledged.map(p => p.supplierId),...supplierOrders.map(order=>order.supplierId),
    ...[...prepared.values()].flatMap(state=>state.preparations.map(p=>p.supplierId))])];
  const calendars = (
    await tx.query(
      `SELECT f.id::text AS supplier_id,COALESCE(f.nom,f.raison_sociale) AS name,c.*,
    COALESCE((SELECT json_agg(json_build_object('start',start_date::text,'end',end_date::text)) FROM public.programmation_calendar_closures WHERE calendar_id=c.id),'[]') AS closed_dates
    FROM public.fournisseurs f LEFT JOIN public.subcontract_supplier_calendars sc ON sc.supplier_id=f.id
    LEFT JOIN public.programmation_calendars c ON c.id=COALESCE(sc.calendar_id,(SELECT id FROM public.programmation_calendars WHERE active
      AND(SELECT count(*) FROM public.programmation_calendars WHERE active)=1)) AND c.active WHERE f.id=ANY($1::uuid[])`,
      [suppliers],
    )
  ).rows;
  for (const supplierId of suppliers) {
    const row = calendars.find((c) => c.supplier_id === supplierId);
    if (!row) continue;
    const hours = (v: string) => {
      const [h, m] = v.split(":").map(Number);
      return h * 60 + m;
    };
    const closedDates: string[] = [];
    for (const c of row.closed_dates)
      for (
        let day = Date.parse(c.start);
        day <= Date.parse(c.end);
        day += 86400000
      )
        closedDates.push(new Date(day).toISOString().slice(0, 10));
    const shifts = (row.working_days ?? []).map((day: number) => ({
      weekday: day % 7,
      startMinute: hours(row.day_start),
      endMinute: hours(row.day_end),
    }));
    const oldestCommitment = [
      ...flows.filter(p=>p.supplierId===supplierId && p.departedAt).map(p=>p.departedAt!),
      ...supplierOrders.filter(order=>order.supplierId===supplierId).map(order=>order.sentAt),
    ].sort()[0];
    const start = new Date(
      Math.max(
        Date.parse(to) - 366 * 86400000,
        Math.min(
          Date.parse(from),
          oldestCommitment ? Date.parse(oldestCommitment) : Date.parse(from),
        ),
      ),
    ).toISOString();
    resources.push({
      id: "supplier:" + supplierId,
      kind: "SUPPLIER",
      label: row.name,
      timezone: row.timezone ?? "Europe/Paris",
      version: JSON.stringify(row),
      availability: shifts.length
        ? expandCalendar(
            { timezone: row.timezone, shifts, closures: [], closedDates },
            start,
            to,
          )
        : [],
    });
  }
  const transfers = [...await readExternalTransfers(tx,flows),...supplierAvailability.transfers];
  for (const task of external) {
    const progress=await readSubcontractForecastPredecessorsTx(tx,task.operationId!);
    const orders = supplierOrders.filter(order=>order.operationId===task.operationId);
    if (!orders.length) task.quantity=provisionalServiceQuantity(task.quantity,progress).quantity;
    const packages = flows.filter((p) => p.operationId === task.operationId);
    const promises = acknowledged.filter(order=>order.operationId===task.operationId)
      .map(order=>({...order, returned: 0, released: 0, lastReturnAt: null}));
    const projectionOrders = projectableExternalOrders({packages,supplierMaterialOrders:orders,acknowledgedServices:promises});
    const savedPreparation = prepared.get(task.operationId!);
    // Purchasing keeps its original forecast evidence. Planning projects the
    // current conforming population without rewriting that evidence or any PO.
    const preparation = savedPreparation && {...savedPreparation,
      preparations:savedPreparation.preparations.map(p=>({...p,quantity:task.quantity}))};
    task.resourceIds = [
      ...new Set([...projectionOrders.map((p) => "supplier:" + p.supplierId),
        ...(preparation?.preparations??[]).filter(p=>projectionOrders.filter(work=>p.orderLineIds.includes(work.orderLineId))
          .reduce((sum,work)=>sum+work.planned,0)<task.quantity).map(p=>'supplier:'+p.supplierId)]),
    ];
    task.eligibleResourceIds = task.resourceIds;
    const projection = externalCompletion(
      projectionOrders,
      task.quantity,
      task.committed?.start ?? from,
      resources,
      new Date().toISOString(),
      preparation?.preparations,
      preparation?.issues,
    );
    const ready = transfers
      .filter((b) => b.operation_id === task.operationId)
      .reduce((n, b) => n + b.effective, 0);
    const firstTransfer = transfers
      .filter((b) => b.operation_id === task.operationId && b.effective > 0)
      .map((b) => new Date(b.created_at).toISOString())
      .sort()[0];
    task.external = {
      packages,
      ...(orders.length ? {supplierMaterialOrders:orders} : {}),
      ...(promises.length ? {acknowledgedServices:promises} : {}),
      preparations:preparation?.preparations,
      preparationIssues:preparation?.issues,
      ...(preparation?.articleLead && !projectionOrders.length && !preparation.preparations.length
        ? {forecastLeadDays:preparation.articleLead.days,forecastLeadBasis:preparation.articleLead.basis} : {}),
      ...projection,
      firstBatchReadyAt: firstTransfer ?? null,
    };
    if (task.committed && projection.fullReadyAt && task.commitment !== "DONE" &&
        projectionOrders.some(order=>order.promisedDate && order.released<order.planned) &&
        Date.parse(task.committed.end) < Date.parse(projection.fullReadyAt)) {
      task.procurementWarnings = [...(task.procurementWarnings ?? []),
        "Le créneau confirmé se termine avant le retour promis. Replanifiez les opérations suivantes."];
    }
    task.good = projectionOrders.reduce((n, p) => n + p.released, 0);
    task.released = ready;
    const departed = packages
      .flatMap((p) => (p.departedAt && (!task.cycleStartedAt || Date.parse(p.departedAt)>=Date.parse(task.cycleStartedAt)) ? [p.departedAt] : []))
      .sort()[0];
    if (departed) {
      task.actual = { ...task.actual, start: departed };
      if (task.commitment !== "DONE") task.commitment = "STARTED";
    }
    task.version = createHash("sha256")
      .update(task.version + JSON.stringify([packages,preparation,progress,...(promises.length ? [promises] : []),...(orders.length ? [orders,ready] : [])]))
      .digest("hex");
    for (const edge of dependencies.filter((d) => d.predecessorId === task.id))
      edge.releasedQuantity = transfers
        .filter(
          (b) =>
            "op:" + b.operation_id === edge.predecessorId &&
            "op:" + b.successor_operation_id === edge.successorId,
        )
        .reduce((n, b) => n + b.effective, 0);
  }
}
