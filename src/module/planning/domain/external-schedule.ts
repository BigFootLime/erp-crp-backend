import { civilDate } from "./planning-civil-date";
import type { CentralTask, Resource } from "../types/planning-central.types";
import type { ExternalServicePreparation, SubcontractFlow } from "../../subcontract/subcontract-flow.types";

type ProjectionOrder = Pick<SubcontractFlow,"orderLineId"|"supplierId"|"supplierName"|"planned"|"returned"|"released"|"lastReturnAt"|"promisedDate"|"departedAt">
  & Partial<Pick<SubcontractFlow,"lastDepartedAt"|"issued"|"lost"|"leadDays"|"leadBasis">>
  & { availabilityStartAt?: string };

export function projectableExternalOrders(external: Pick<NonNullable<CentralTask["external"]>,"packages"|"supplierMaterialOrders"|"acknowledgedServices">): ProjectionOrder[] {
  return [
    ...external.packages,
    ...(external.supplierMaterialOrders ?? []).map(order=>({...order,departedAt:null,availabilityStartAt:order.sentAt})),
    // A confirmed order is a promise, not a physical dispatch of CRP's parts.
    ...(external.acknowledgedServices ?? []).map(order=>({...order,departedAt:null})),
  ];
}

/** No supplier is selected yet. Only estimate the lead on the linked article.
 * A supplier calendar, a purchase order or an acknowledged return takes precedence. */
export function provisionalServiceReturn(start: string, external: NonNullable<CentralTask["external"]>) {
  if (external.plannedReturnAt) return external.plannedReturnAt;
  const days = external.forecastLeadDays;
  if (days == null || !Number.isInteger(days) || days < 0 || days > 3660) return undefined;
  if (!external.forecastLeadBasis) return new Date(Date.parse(start) + days * 86400000).toISOString();
  const zone = "Europe/Paris";
  const first = civilDate(start, zone);
  const target = new Date(first + "T00:00:00Z");
  if (external.forecastLeadBasis === "CALENDAR") {
    target.setUTCDate(target.getUTCDate() + days);
  } else {
    for (let remaining = days; remaining > 0;) {
      target.setUTCDate(target.getUTCDate() + 1);
      if (target.getUTCDay() !== 0 && target.getUTCDay() !== 6) remaining--;
    }
  }
  return promiseEnd(target.toISOString().slice(0,10), zone);
}

function latest(dates: string[]) {
  return dates.reduce((a,b) => Date.parse(a) >= Date.parse(b) ? a : b);
}

/** A supplier promise is a civil day, available only once that day has ended. */
export function promiseEnd(date: string, timezone: string) {
  const target = Date.parse(date + "T00:00:00Z") + 86400000;
  let guess = target;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let i = 0; i < 3; i++) {
    const p = formatter.formatToParts(new Date(guess)),
      get = (k: string) => p.find((x) => x.type === k)!.value;
    const shown = Date.parse(
      `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}Z`,
    );
    guess += target - shown;
  }
  return new Date(guess).toISOString();
}
function estimatedReturn(start: string, calendar: Resource, lead: number, basis: ProjectionOrder["leadBasis"]) {
  const first = civilDate(start, calendar.timezone);
  if (!Number.isInteger(lead) || lead < 0 || lead > 3660) return null;
  if (basis === "CALENDAR") {
    const target = new Date(first + "T00:00:00Z");
    target.setUTCDate(target.getUTCDate() + lead);
    return promiseEnd(target.toISOString().slice(0,10), calendar.timezone);
  }
  const ends = new Map<string,string>();
  for (const interval of calendar.availability) {
    const day = civilDate(interval.start, calendar.timezone);
    if (day < first || (lead === 0 ? Date.parse(interval.end) <= Date.parse(start) : day === first)) continue;
    if (!ends.has(day) || Date.parse(ends.get(day)!) < Date.parse(interval.end)) ends.set(day,interval.end);
  }
  const day = [...ends.keys()].sort()[Math.max(0,lead-1)];
  return day ? ends.get(day) ?? null : null;
}

export function externalCompletion(
  packages: ProjectionOrder[],
  quantity: number,
  earliest: string,
  resources: Resource[],
  now: string,
  preparations: ExternalServicePreparation[] = [],
  preparationIssues: string[] = [],
) {
  if(!Number.isFinite(quantity)||quantity<=0||!Number.isFinite(Date.parse(earliest))||!Number.isFinite(Date.parse(now)))
    return {fullReadyAt:null,issues:[...preparationIssues,'Quantité ou date de départ de la prestation à vérifier.']};
  if (preparations.length) return preparedCompletion(packages,quantity,earliest,resources,now,preparations,preparationIssues);
  const issues: string[] = [],
    dates: string[] = [];
  issues.push(...preparationIssues);
  if (packages.reduce((n, p) => n + p.planned, 0) < quantity)
    issues.push("La commande sous-traitant ne couvre pas toute la quantité.");
  for (const p of packages) {
    const calendar = resources.find((r) => r.id === "supplier:" + p.supplierId);
    if (p.lost && p.lost > 0) {
      issues.push(`${p.supplierName} · ${p.lost} pièce(s) manquante(s) à la clôture. Vérifiez le solde de l’OF.`);
      continue;
    }
    if (p.returned >= p.planned && p.released >= p.planned && p.lastReturnAt) {
      dates.push(p.lastReturnAt);
      continue;
    }
    if (p.returned > p.released) {
      issues.push(
        `${p.supplierName} : ${p.returned - p.released} pièces indisponibles pour la suite (libération qualité ou affectation au stock à vérifier).`,
      );
      continue;
    }
    if (!calendar) {
      issues.push(`${p.supplierName} : calendrier à définir.`);
      continue;
    }
    // A batch already dispatched keeps its actual date. The last pieces still
    // in the workshop cannot spend their supplier lead time before departure.
    const lastDeparture = p.lastDepartedAt ?? p.departedAt;
    const start = p.availabilityStartAt ?? (lastDeparture && (p.issued == null || p.issued >= p.planned)
      ? lastDeparture : latest([earliest, now, ...(lastDeparture ? [lastDeparture] : [])]));
    const end = p.promisedDate ? promiseEnd(p.promisedDate, calendar.timezone)
      : estimatedReturn(start,calendar,p.leadDays ?? 5,p.leadBasis);
    if (!end)
      issues.push(`${p.supplierName} · Vérifiez le délai et les jours disponibles dans le calendrier.`);
    else if (
      Date.parse(end) <= Date.parse(now) ||
      Date.parse(end) <= Date.parse(start)
    )
      issues.push(
        `${p.supplierName} : date de retour dépassée ou incompatible, nouvelle promesse nécessaire.`,
      );
    else dates.push(end);
  }
  return {
    fullReadyAt: issues.length || !dates.length ? null : latest(dates),
    issues,
  };
}

/** A forecast uses the selected catalogue lead time, without creating a shipment,
 * returned quantity, supplier acknowledgement, or material-origin allocation. */
function preparedCompletion(packages:ProjectionOrder[],quantity:number,earliest:string,resources:Resource[],now:string,
  preparations:ExternalServicePreparation[],preparationIssues:string[]) {
  const issues=[...preparationIssues],dates:string[]=[];
  const usedLines=new Set<string>(),usedPurchases=new Set<string>();
  for(const preparation of preparations) {
    if(usedPurchases.has(preparation.purchaseId)||preparation.quantity!==quantity) {
      issues.push('Actualisez la quantité et les prestations de la préparation fournisseur.');continue;
    }
    usedPurchases.add(preparation.purchaseId);
    if(preparation.orderLineIds.some(id=>usedLines.has(id))) {
      issues.push('Une ligne fournisseur ne peut pas couvrir deux prestations.');continue;
    }
    preparation.orderLineIds.forEach(id=>usedLines.add(id));
    const actual=packages.filter(p=>preparation.orderLineIds.includes(p.orderLineId));
    const packaged=actual.reduce((sum,p)=>sum+p.planned,0);
    if(actual.length) {
      const result=externalCompletion(actual,packaged,earliest,resources,now);
      issues.push(...result.issues);
      if(result.fullReadyAt)dates.push(result.fullReadyAt);
    }
    if(packaged>=quantity)continue;
    const calendar=resources.find(r=>r.id==='supplier:'+preparation.supplierId);
    if(!calendar||(!preparation.due&&preparation.leadBasis!=="CALENDAR"&&!calendar.availability.length)) {issues.push(`${preparation.supplierName} : calendrier à définir.`);continue;}
    const start=new Date(Math.max(Date.parse(earliest),Date.parse(now))).toISOString();
    const end=preparation.due ? promiseEnd(preparation.due,calendar.timezone)
      : preparation.leadDays==null ? null : estimatedReturn(start,calendar,preparation.leadDays,preparation.leadBasis);
    if(!end)issues.push(`${preparation.supplierName} : délai estimé ou calendrier à compléter.`);
    else if(Date.parse(end)<=Date.parse(start))issues.push(`${preparation.supplierName} : le retour estimé précède la disponibilité des pièces.`);
    else dates.push(end);
  }
  if(packages.some(p=>!usedLines.has(p.orderLineId)))issues.push('Rapprochez les commandes fournisseur de leur prestation avant de planifier le complément.');
  return {fullReadyAt:issues.length||!dates.length?null:latest(dates),issues};
}
