export type AppNotificationSeverity = "info" | "success" | "warning" | "error";

export type DemandPlanningImpact = {
  source_version: string
  site: string
  submitted: boolean
  change_count: number
  advances: number
  lines: Array<{
    reference: string
    article: string
    kind: "FIRM" | "FORECAST"
    removed: boolean
    previous_date: string | null
    previous_quantity: number | null
    previous_unit: string | null
    requested_date: string
    quantity: number
    unit: string
    advance_days: number | null
    commitment_date: string | null
    commitment_advance_days: number | null
    order_number: string | null
    bound: boolean
    work_orders: string[]
    work_order_dates?: Array<{
      id: number
      number: string
      planned_end: string | null
      planned_gap_days: number | null
      forecast_date: string | null
      forecast_phase: number | null
      forecast_gap_days: number | null
      forecast_pending: boolean
      focus_date: string | null
    }>
  }>
}

export type AppNotification = {
  planning_impact?: DemandPlanningImpact;
  id: string;
  user_id: number;
  kind: string;
  title: string;
  message: string;
  severity: AppNotificationSeverity;
  action_url: string | null;
  action_label: string | null;
  action_key: string | null;
  action_available: boolean;
  action_unavailable_reason: "FORBIDDEN" | "EXPIRED" | "ACCESS_UNAVAILABLE" | null;
  entity_type: string | null;
  entity_id: string | null;
  module_key: string | null;
  payload: Record<string, unknown>;
  created_at: string;
  read_at: string | null;
  expires_at: string | null;
  muted_until: string | null;
  escalated_at: string | null;
  escalation_level: number;
  state: "ACTIVE" | "READ" | "MUTED" | "EXPIRED";
};

export type AppNotificationsList = {
  items: AppNotification[];
  total: number;
  unread_total: number;
  muted_total: number;
  expired_total: number;
};
