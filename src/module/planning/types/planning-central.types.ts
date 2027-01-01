/** API v2: canonical business IDs, never copies of production/stock ledgers. */
export type CentralView = "global" | "machines" | "cutting" | "programming" | "external" | "internal";
export type Commitment = "FORECAST" | "COMMITTED" | "STARTED" | "DONE";
export type ResourceKind = "MACHINE" | "POSTE" | "PERSON" | "SUPPLIER";
export type Interval = { start: string; end: string };
export type CapacityBooking = Interval & { resourceId: string };
export type Resource = {
  id: string; kind: ResourceKind; label: string; timezone: string;
  /** A machine and its linked workstations share the same physical capacity. */
  capacityId?: string;
  workshopIssue?: {
    state: "OUT_OF_SERVICE" | "MAINTENANCE" | "BREAKDOWN" | "INCIDENT";
    since: string;
    operationId: string | null;
  };
  machineGroup?: "MILLING" | "TURNING" | "OTHER";
  dailyWorkingMinutes?: number;
  displayAvailability?: Interval[];
  staffing?: Interval & { effectiveRate: number };
  /** Distinguishes a known closed calendar from an absent calendar. */
  calendarConfigured?: boolean;
  /** Current scheduling eligibility; open maintenance holds disable capacity. */
  capacityEnabled?: boolean;
  /** Explicit UTC intervals obtained from the resource's local civil calendar. */
  availability: Interval[]; qualifiedTaskIds?: string[]; version: string;
  unavailability?: Array<Interval & { id:string; title:string; description:string|null; kind:string }>;
};
export type Dependency = {
  predecessorId: string; successorId: string; transferQuantity: number | null;
  routeSequence?: boolean;
  componentSupply?: boolean;
  /** Already released for this successor, not merely reported good. */
  releasedQuantity: number; lagMinutes: number;
};
export type Estimate = {
  routingSetupMinutes?: number; routingUnitMinutes?: number; setupObservations?: number; learnedAt?: string | null;
  policy: string; setupMinutes: number; unitMinutes: number; remainingMinutes: number;
  provenance: "ROUTING" | "HISTORY" | "CURRENT"; confidence: "INITIAL" | "LIMITED" | "CONSOLIDATED";
  observations: number; dispersionMinutes: number | null; provisional: boolean;
  excluded: Array<{ id: string; reason: string }>;
};
export type SupplierMaterialOrder = {
  operationId: string; orderId: string; orderCode: string; orderLineId: string;
  supplierId: string; supplierName: string; planned: number; sentAt: string; promisedDate: string | null; leadDays: number | null; leadBasis?:"WORKING"|"CALENDAR";
  returned: number; released: number; lastReturnAt: string | null;
};

export type SeriesPhase = {
  groupId:string; leader:string; follower:string; baseOfId:number; additionalOfId:number;
  baseNumber:string; additionalNumber:string; baseQuantity:number; additionalQuantity:number; phase:number;
  sharedBlank?: { blanks:number; base_per_blank:number; additional_per_blank:number } | null;
}

export type CentralTask = {
  machiningSeries?: SeriesPhase;
  sharedBlankConfirmation?: { id: number; number: string };
  requiresPlanningConfirmation?: boolean;
  resourceIssues?: Array<{code:string;message:string;actionPath:string}>;
  progressPercent?: number;
  external?: { packages: import('../../subcontract/subcontract-flow.types').SubcontractFlow[];
    preparations?: import('../../subcontract/subcontract-flow.types').ExternalServicePreparation[];
    supplierMaterialOrders?: SupplierMaterialOrder[];
    acknowledgedServices?: SupplierMaterialOrder[];
    preparationIssues?: string[];
    fullReadyAt:string|null; firstBatchReadyAt:string|null; issues:string[];plannedReturnAt?:string;forecastLeadDays?:number;forecastLeadBasis?:"WORKING"|"CALENDAR" };
  /** Read-only impact on the reserved routing. Technical readiness remains independent. */
  materialImpact?: {
    status: 'BLOCKED' | 'PARTIAL' | 'UNCONFIRMED' | 'UPSTREAM'
    availableAt: string | null
    message: string
    affected: number
    completion: string | null
  }
  procurementWarnings?:string[];
  resourceEstimates?: Record<string, Estimate>;
  cuttingSurplusPieces?: number;
  cuttingCapacityFloorMinutes?: number;
  pendingCuttingSurplus?: number;
  id: string; source: "OPERATION" | "PROGRAMMING" | "DRAFT";
  operationId: string | null; programmingId: string | null; ofId: number | null; orderId: number | null;
  clientId?: string | null;
  /** Optional canonical client metadata for operation identification; no client-list permission required. */
  clientCode?: string | null;
  clientColor?: string | null;
  clientDependencyCurrentPct?: number | null;
  clientDependencyTargetPct?: number | null;
  /** Canonical type from the frozen routing, never inferred from its label. */
  operationType?: string | null;
  programNumber?: string | null;
  ofNumber: string | null; reference: string; revision: string | null; label: string;
  /** Display identity of the plan and its human-readable index, from the OF's technical dossier. */
  planReference?: string | null;
  pieceIndex?: string | null;
  pieceDesignation?: string | null;
  /** Canonical operation phase; absent in older API versions, null for non-operations. */
  phase?: number | null;
  view: Exclude<CentralView, "global" | "machines" | "internal"> | "machines";
  internal: boolean; internalPurpose: string | null; quantity: number;
  quantityUnit?: "BLANK"; orderQuantity?: number;
  good: number; scrap: number; rework: number; released: number;
  resourceIds: string[]; eligibleResourceIds: string[];
  /** Suggested placement only; never an assignment or capacity commitment. */
  forecastResourceIds?: string[] | null;
  committed: Interval | null; forecast: Interval | null; actual: Partial<Interval> | null;
  commitment: Commitment; locked: boolean; readiness: "READY" | "DRAFT" | "MISSING";
  /** Latest immutable recovery resumption; older shipments belong to prior cycles. */
  cycleStartedAt?: string | null;
  blockers: string[]; earliestStart: string | null; due: string | null;
  priority: number; createdAt: string; version: string; estimate: Estimate | null;
};
export type ScheduleChange = { taskId: string; before: Interval | null; beforeResourceIds?: string[]; after: Interval; resourceIds: string[] };
export type ScheduleConflict = {
  taskId: string; code: string; message: string; relatedTaskId?: string;
  /** False only for an unrequested, uncommitted downstream step awaiting preparation. Absence blocks. */
  blocking?: boolean;
};
export type PlanningDeliveryImpact = {
  ofId: number; ofNumber: string; orderNumber: string; orderId: number
  reference: string | null; due: string | null; departure: string | null
  originalReference?: string | null
  originalDue: string | null; remaining: number | null
  steps: Array<{ phase: number | null; kind: string; label: string; before: string | null; after: string | null }>
}
export type ScheduleResult = {
  deliveryImpacts?: PlanningDeliveryImpact[];
  changes: ScheduleChange[]; forecasts: Record<string, Interval>;
  conflicts: ScheduleConflict[]; feasible: boolean; affected: string[];
};
export type CoverageSource = {
  id: string; kind: "PHYSICAL" | "PURCHASE" | "PRODUCTION" | "FORECAST";
  articleId: string; revision: string | null; unit: string; contractId: string | null;
  quantity: number; usable: boolean; availableAt: string | null; version: string;
  /** Disjoint existing commitment slices, or net free supply after ALL OFs.
   * Free supply is shared evidence, never a new allocation or an additive OF total. */
  scope?: "ASSIGNED" | "FREE";
  state?: "PHYSICAL" | "EXPECTED" | "BLOCKED" | "DRAFT";
  label?: string; referenceId?: string; lineId?: string;
  ownerClientId?: string | null;
};
export type DemandCoverage = {
  ofId: number; operationId: string | null; sourceRef: string; label: string;
  kind: "MATERIAL";
  consumed: number; reserved: number; usableReserved: number; reservedBlocked: number;
  /** Existing module proposal: not reserved, not counted in the forecast. */
  stockAvailable: number;
  expected: number; receivedBlocked: number; draft: number;
  /** Still without any commitment; drafts and blocked receipts avoid duplicate buying. */
  missing: number; toPrepare: number;
  /** Includes draft/blocked commitments which cannot secure a start. */
  unsecured: number;
  availableAt: string | null; issues: string[]; sourceIds: string[];
};
export type Demand = {
  id: string; articleId: string; compatibleRevisions: Array<string | null>; unit: string;
  contractId: string | null; quantity: number; due: string | null;
  coverage?: DemandCoverage;
};
export type Allocation = {
  id: string; sourceId: string; demandId: string; quantity: number;
  /** Each transferred quantity is covered by a linked physical reservation. */
  transferredQuantity: number; cancelled: boolean;
};
export type CoverageProposal = {
  demandId: string; allocations: Array<{ sourceId: string; quantity: number; late: boolean; unsecured: boolean }>;
  existing: number; missing: number; risks: string[];
};
export type CentralSnapshot = {
  learningState?: { calculated_at: string | null; last_error: string | null; pending: number; oldest_pending_at: string | null; processed_operations: string };
  forecastState?: import('../repository/planning-forecast.repository').ForecastState;
  apiVersion: 2; revision: string; generatedAt: string; stale: boolean;
  activation: "OBSERVE" | "READ" | "SIMULATE" | "COMMIT" | "EXECUTE" | "LEARN";
  tasks: CentralTask[]; resources: Resource[]; dependencies: Dependency[];
  sources: CoverageSource[]; demands: Demand[]; allocations: Allocation[];
  coverageAvailable: boolean;
  total: number; nextCursor: string | null;
};
