import {HttpError} from "../../../utils/httpError";

/** Availability is a ceiling for this operation, never finished-goods stock. */
export type OperationBlocker = {code: string; message: string; action: string; target: "dossier" | "matiere" | "operations" | "qualite" | "programmation" | "planning"};
export type OperationReadinessFacts = {
  id: string; label: string; phase: number; status: string; targetQuantity: number; processedQuantity: number;
  componentCeiling?: number;
  componentIssue?: {issued:number; remaining:number; error:string|null};
  dossierComplete: boolean; executionStatus: string; planned: boolean; machineBlocked: boolean;
  planningConfirmationRequired?: boolean;
  conversionBlocked?: boolean;
  symmetricSplit?: { commonNumber: string; waiting: boolean; routeMatches: boolean; quantityCeiling?: number };
  sharedBlankBlocked?: string;
  preparationMissing: boolean; programRequired: boolean; programReady: boolean; qualityBlocked: boolean;
   componentsMissing: boolean; inspectionMissing?: boolean; wholeOfMaterialBlockers?: string[];
  permitCoveredBlanks?: boolean;
  materials: Array<{label: string; availableBlanks: number; quantityUnit?: "PENDING" | "PIECES"; allowPartial: boolean; shortfallAccepted?: boolean; blockers: string[]}>;
  predecessors: Array<{id: string; label: string; done: boolean; good: number; accountedForByScrap?: boolean; transferred: number; partial: boolean; minimum: number; requireTransfer?: "conversion" | boolean}>;
};

/** Only whole extra pieces may be declared. The customer and planning target stay nominal. */
export function workshopQuantityTolerance(planned: number) {
  return Math.floor(Math.max(0, planned) / 10);
}

/** Only net good blanks from material debits count, never a promise or a reservation. */
export function cutShortfallWithinTolerance(target: number, good: number) {
  return Number.isSafeInteger(good) && good > 0 && good < target && target - good <= workshopQuantityTolerance(target);
}

export function evaluateOperationReadiness(f: OperationReadinessFacts) {
  const blockers: OperationBlocker[] = [];
  const warnings: OperationBlocker[] = [];
  const block = (code: string, message: string, action: string, target: OperationBlocker["target"]) => blockers.push({code,message,action,target});
  const remaining = Math.max(0, f.targetQuantity - f.processedQuantity);
  const maximumActualRemaining = Math.max(0, f.targetQuantity + workshopQuantityTolerance(f.targetQuantity) - f.processedQuantity);
  let ceiling = f.conversionBlocked ? 0 : Math.min(f.targetQuantity + workshopQuantityTolerance(f.targetQuantity),
    f.componentCeiling ?? Infinity, f.symmetricSplit?.quantityCeiling ?? Infinity);
  if (!["BROUILLON", "PLANIFIE", "EN_COURS", "EN_PAUSE"].includes(f.executionStatus)) block("OF_CLOSED", "Cet OF est clôturé ou annulé.", "Consulter son historique", "dossier");
  if (f.sharedBlankBlocked) {
    ceiling = 0;
    block("SHARED_BLANK_INCOMPLETE", `Brut partagé avec ${f.sharedBlankBlocked}. Vérifiez les deux dossiers et leur liaison matière.`,
      "Vérifier le brut partagé", "dossier");
  }
  if (!f.dossierComplete) block("DOSSIER_INCOMPLETE", "Le dossier doit être Complet avant le démarrage.", "Compléter ou revalider le dossier", "dossier");
  if (!f.planned) block("OPERATION_NOT_PLANNED", "Cette opération ne possède pas de créneau engagé.", "Planifier cette opération", "planning");
  else if (f.planningConfirmationRequired && f.executionStatus === "BROUILLON") block("PLANNING_CONFIRMATION_REQUIRED",
    "Le planning de cet OF doit être validé avant le démarrage.", "Valider le planning", "planning");
  if (["DONE", "CANCELLED", "BLOCKED"].includes(f.status)) block("OPERATION_UNAVAILABLE", f.status === "DONE" ? "Cette opération est déjà terminée." : "Cette opération est suspendue ou annulée.", "Consulter l’opération", "operations");
  if (f.machineBlocked) block("MACHINE_UNAVAILABLE", "La ressource affectée est indisponible.", "Vérifier la ressource ou la réaffecter", "planning");
   if (f.preparationMissing) block("MATERIAL_PREPARATION_MISSING", "La préparation matière de l’OF reste à confirmer ou à rapprocher.", "Compléter la préparation matière", "matiere");
   if (f.inspectionMissing) block("INSPECTION_REQUIRED", "La fiche d’autocontrôle de cet OF n’est pas encore prête.", "Publier le plan de contrôle puis générer la fiche", "qualite");
  if (f.programRequired && !f.programReady) block("PROGRAM_REQUIRED", "Le programme requis n’est pas encore disponible.", "Terminer et référencer le programme", "programmation");
  if (f.qualityBlocked) block("QUALITY_BLOCKED", "Un contrôle applicable ou une non-conformité bloque cette opération.", "Consulter le contrôle et sa décision", "qualite");
  if (f.componentsMissing) block("COMPONENTS_MISSING", "Les composants de cet assemblage ne sont pas tous réservés et libérés par la qualité.", "Vérifier la couverture et la qualité des composants", "matiere");
  if (f.componentIssue && !f.componentsMissing && f.status!=='DONE') {
    const {issued,remaining:toIssue,error}=f.componentIssue;
    if (error || (toIssue>0 && issued<=f.processedQuantity))
      block("ASSEMBLY_WITHDRAWAL_REQUIRED", error ?? "Sortez les composants du prochain ensemble avant de poursuivre le montage.", "Sortir les composants", "matiere");
    else if (toIssue>0) warnings.push({code:"ASSEMBLY_PARTIAL_ISSUE",
      message:issued+" sur "+f.targetQuantity+" ensembles en montage. Sortez les composants restants avant de terminer la phase.",
      action:"Consulter les composants",target:"matiere"});
  }
  if (f.conversionBlocked) block("PHYSICAL_CONVERSION_PREDECESSOR_REQUIRED", "Cette conversion doit suivre une seule phase physique.", "Vérifier l’ordre des opérations et les dépendances", "operations");
  if (f.symmetricSplit && (!f.symmetricSplit.routeMatches || f.symmetricSplit.waiting)) {
    ceiling = 0;
    if (!f.symmetricSplit.routeMatches)
      block("SYMMETRIC_SPLIT_ROUTE_CHANGED", "La première phase a changé depuis le rattachement de la paire.", "Vérifier la gamme", "operations");
    else block("SYMMETRIC_SPLIT_WAITING", `La séparation attend la fin de ${f.symmetricSplit.commonNumber} et son autocontrôle.`,
      "Confirmer la séparation sur l’OF commun", "operations");
  }
  for(const reason of f.wholeOfMaterialBlockers??[]) block('OF_FULL_MATERIAL_REQUIRED',reason,
    'Vérifier les exigences et les réservations dans Matière et achats', 'matiere');
  for (const m of f.materials) {
    ceiling = Math.min(ceiling, Math.max(0, Math.floor(m.availableBlanks)));
    for (const reason of m.blockers) block("MATERIAL_BLOCKED", `${m.label} : ${reason}`, "Vérifier les lots réservés", "matiere");
    if (!f.permitCoveredBlanks && !m.allowPartial && !m.shortfallAccepted && m.availableBlanks < f.targetQuantity) {
      const unit = m.quantityUnit === "PIECES" ? "pièce" : "brut";
      const message = m.quantityUnit === "PENDING"
        ? m.label + " · Confirmez la règle de débit pour connaître le nombre de bruts utilisables."
        : m.label + " · " + m.availableBlanks + " sur " + f.targetQuantity + " " + unit + (f.targetQuantity === 1 ? " nécessaire." : "s nécessaires.");
      block("FULL_MATERIAL_REQUIRED", message, "Couvrir le manque matière", "matiere");
    }
  }
  const partialPredecessors: OperationReadinessFacts["predecessors"] = [];
  for (const p of f.predecessors) {
    // An explicit released transfer is required for an unfinished predecessor.
    // A good quantity declaration alone never means the batch was transferred.
    const available = p.requireTransfer ? Math.max(0,p.transferred) : Math.max(0,p.good);
    ceiling = Math.min(ceiling, available);
    // An unfinished routing step is an acknowledged warning. Physical quantity
    // ceilings and external quality release still govern actual declarations.
    const lossExplained = p.accountedForByScrap && available > 0 && available === p.good && p.requireTransfer !== true;
    // A setup allowance suppresses only the prompt for a completed internal step.
    // Never extend a quantity ceiling, infer scrap, or waive a required transfer.
    const setupGap = p.done && !p.requireTransfer && available > 0 &&
      f.targetQuantity - available <= Math.max(1, workshopQuantityTolerance(f.targetQuantity));
    if (!p.done || (available < f.targetQuantity && !lossExplained && !setupGap)) partialPredecessors.push(p);
    if (p.requireTransfer && available <= 0) {
      if (p.requireTransfer === "conversion") block("PHYSICAL_CONVERSION_TRANSFER_REQUIRED",
        `${p.label} : aucun lot complet n’est encore transféré.`, "Vérifier le transfert à cette phase", "operations");
      else block('EXTERNAL_TRANSFER_REQUIRED',
        `${p.label} : aucune pièce retournée et libérée par la qualité n’est encore transférée.`, 'Vérifier le retour de sous-traitance', 'qualite');
    }
  }
  const declarableQuantity = Math.max(0, Math.floor(ceiling - f.processedQuantity));
  const availableQuantity = Math.min(remaining, declarableQuantity);
  // Use the effective ceiling after all predecessors and quantities already processed.
  const notice = declarableQuantity === 0 ? "Aucune pièce supplémentaire à déclarer sur cette phase."
    : declarableQuantity === 1 ? "Une pièce disponible à déclarer sur cette phase."
    : declarableQuantity + " pièces disponibles à déclarer sur cette phase.";
  for (const p of partialPredecessors) warnings.push({
    code: "PREDECESSOR_PARTIAL:" + p.id,
    message: p.label + (p.done ? " est terminée avec une quantité partielle. " : " est encore en cours. ") + notice,
    action: "Consulter l’étape précédente", target: "operations",
  });
  const canContinue = remaining > 0 || (f.status === "RUNNING" && declarableQuantity > 0);
  if (!canContinue) block("QUANTITY_COMPLETE", "Toute la quantité de cette opération est déjà déclarée.", "Vérifier puis terminer l’opération", "operations");
  else if (!declarableQuantity && !blockers.length && f.materials.some(m => m.shortfallAccepted)
      && cutShortfallWithinTolerance(f.targetQuantity, f.processedQuantity))
    block("QUANTITY_COMPLETE", "La découpe respecte la tolérance atelier. Vous pouvez terminer l’opération.", "Terminer l’opération", "operations");
  else if (!declarableQuantity && !blockers.length && !f.predecessors.length) block("QUANTITY_UNAVAILABLE", "Aucune quantité supplémentaire n’est encore utilisable sur cette opération.", "Vérifier la matière et les étapes précédentes", "matiere");
  return {id:f.id,label:f.label,phase:f.phase,status:f.status,targetQuantity:f.targetQuantity,processedQuantity:f.processedQuantity,
    remainingQuantity:remaining,availableQuantity,declarableQuantity,maximumActualRemaining,canStart:canContinue&&!blockers.length,partial:availableQuantity<remaining,blockers,warnings};
}

export function canRecordBarSurplus(operation: {
  barSurplusAllowed: boolean; status: string; canStart: boolean;
  remainingQuantity: number; blockers: ReadonlyArray<{code:string}>;
}) {
  return operation.barSurplusAllowed && operation.status==='RUNNING' && (operation.canStart
    || (operation.remainingQuantity===0&&operation.blockers.length>0&&operation.blockers.every(b=>b.code==='QUANTITY_COMPLETE')));
}

/** Good, rejected, awaiting inspection and awaiting rework are exclusive outputs.
 * Rework time is recorded as an activity; resolving an output needs a correction. */
export function assertOperationQuantityCeiling(f: {
  executionStatus:string; operationStatus:string; available:number; consumedAvailable:number|null;
  good:number; scrap:number; pending:number; rework:number;
}) {
  if (!["EN_COURS","EN_PAUSE"].includes(f.executionStatus) || !["RUNNING","READY"].includes(f.operationStatus))
    throw new HttpError(409,"OPERATION_NOT_STARTED","Démarrez cette opération avant de déclarer son avancement.");
  const added=f.good+f.scrap+f.pending+f.rework;
  if(added>f.available+1e-9)
    throw new HttpError(409,"OPERATION_QUANTITY_UNAVAILABLE","La quantité déclarée dépasse les pièces autorisées pour cette opération.",{available:f.available,declared:added});
  if(f.consumedAvailable!==null&&added>f.consumedAvailable+1e-9)
    throw new HttpError(409,"MATERIAL_DEBIT_REQUIRED","Déclarez le débit avec la matière réellement consommée avant de déclarer ces bruts.",{consumedAvailable:f.consumedAvailable});
}
