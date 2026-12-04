import { z } from "zod";

const PARK_URL = "https://c-pulse.croix-rousse-precision.fr/api/cpulse-relay/telemetry/park";
const uuid = z.string().uuid().transform(id => id.toLowerCase());
const observed = z.string().datetime({ offset: true });
const observation = <T extends [string, ...string[]]>(values: T) =>
  z.object({ value: z.enum(values), at: observed }).nullish();

const reportSchema = z.object({
  machine_id: uuid,
  state: z.enum(["current", "unavailable", "unconfigured"]),
  read_at: observed.nullish(),
  availability: observation(["available", "unavailable"]),
  power: observation(["on", "off"]),
  execution: observation(["active", "ready", "program_completed", "interrupted", "wait",
    "feed_hold", "stopped", "optional_stop", "program_stopped"]),
  conditions: z.array(z.object({ level: z.enum(["normal", "warning", "fault", "unavailable"]) })).max(500).default([]),
});

const parkSchema = z.object({
  authorized_machine_ids: z.array(uuid).max(10_000),
  reports: z.array(z.unknown()).max(10_000),
});

type ReadStatus = "disabled" | "unavailable" | "denied" | "ready";
type SignalState = "cycle" | "ready" | "stopped" | "off" | "fault" | "unknown";
type Signal = { resourceId: string; state: SignalState; warning: boolean; readAt: string | null };
type Park = { status: ReadStatus; signals: Signal[] };
type Scope = { authorization: string; company: string; database: "cerp_prod" | "cerp_test" };

function stateOf(report: z.infer<typeof reportSchema>): SignalState {
  if (report.state === "unconfigured") return "unknown";
  if (report.conditions.some(condition => condition.level === "fault")) return "fault";
  if (report.power?.value === "off") return "off";
  if (report.state !== "current" || report.availability?.value !== "available") return "unknown";
  const execution = report.execution?.value;
  if (execution === "active") return "cycle";
  if (execution === "ready" || execution === "program_completed") return "ready";
  return execution ? "stopped" : "unknown";
}

export function projectPlanningMachineSignals(payload: unknown): Park {
  const park = parkSchema.parse(payload);
  const scope = new Set(park.authorized_machine_ids);
  const signals = new Map<string, Signal>();
  for (const raw of park.reports) {
    const report = reportSchema.safeParse(raw);
    if (!report.success || !scope.has(report.data.machine_id)) continue;
    const value = report.data;
    const resourceId = "machine:" + value.machine_id;
    const readAt = value.state === "unconfigured" ? null : value.read_at ?? null;
    const previous = signals.get(resourceId);
    if (previous?.readAt && (!readAt || Date.parse(previous.readAt) >= Date.parse(readAt))) continue;
    signals.set(resourceId, {
      resourceId, state: stateOf(value), readAt,
      warning: readAt !== null && value.conditions.some(condition => condition.level === "warning"),
    });
  }
  return { status: "ready", signals: [...signals.values()] };
}

/** The C-Pulse relay revalidates the caller's session and machine permissions. */
export async function readPlanningMachineSignals(
  scope: Scope, signal: AbortSignal, request: typeof fetch = fetch,
): Promise<Park> {
  try {
    const response = await request(PARK_URL, {
      method: "GET",
      headers: {
        Authorization: scope.authorization,
        "X-CERP-Company": scope.company,
        "X-CERP-Database": scope.database,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    });
    if (response.status === 401 || response.status === 403) return { status: "denied", signals: [] };
    if (!response.ok) return { status: "unavailable", signals: [] };
    return projectPlanningMachineSignals(await response.json());
  } catch {
    return { status: "unavailable", signals: [] };
  }
}
