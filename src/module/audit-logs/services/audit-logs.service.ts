import type { CreateAuditLogBodyDTO, ListAuditLogsQueryDTO } from "../validators/audit-logs.validators";
import * as repo from "../repository/audit-logs.repository";
import { capabilityLabels, isSensitiveCapability } from "../../access-control/domain/sensitive-capabilities";

export async function svcCreateAuditLog(params: {
  user_id: number;
  body: CreateAuditLogBodyDTO;
  ip: string | null;
  user_agent: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
}) {
  return repo.repoInsertAuditLog(params);
}

export async function svcListAuditLogs(filters: ListAuditLogsQueryDTO) {
  const result = await repo.repoListAuditLogs(filters);
  return { ...result, items: result.items.map(entry => {
    if (entry.event_type !== "ACTION" || entry.action !== "SENSITIVE_CAPABILITY_CHANGED" ||
        entry.entity_type !== "account_capability" || entry.details === null || typeof entry.details !== "object")
      return entry;
    const { capability, granted } = entry.details as Record<string, unknown>;
    if (!isSensitiveCapability(capability) || typeof granted !== "boolean") return entry;
    return { ...entry, capability_change: { label: capabilityLabels[capability] ?? capability, granted } };
  }) };
}
