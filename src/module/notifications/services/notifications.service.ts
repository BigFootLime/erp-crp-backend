import { createHash } from "node:crypto";
import { cleanReportText, type ErrorReport } from "../validators/notifications.validators";
import { listDepositImpacts } from "../../demand-pilot/repository/notification-impact.repository";
import { roleHasPlanningCapability } from "../../planning/domain/planning-rbac";
import { logger } from "../../../shared/observability/logger";
import type { AppNotification, AppNotificationsList } from "../types/notifications.types";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import type { ListNotificationsQueryDTO } from "../validators/notifications.validators";
import type { AccessAuditContext } from "../../access-control/types/access-control.types";
import { resolveModuleKeyForPath } from "../../access-control/domain/module-catalog";
import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import {
  repoListAppNotifications,
  repoPrepareErrorReport,
  repoCreateAppNotifications,
  REPORT_KIND,
  repoMarkAllAppNotificationsRead,
  repoMarkAppNotificationRead,
  repoEscalateNotification,
  repoGetNotificationForUpdate,
  repoMuteNotification,
  withNotificationTransaction,
} from "../repository/notifications.repository";

export async function svcListAppNotifications(params: {
  user_id: number;
  user_role?: string | null;
  query: ListNotificationsQueryDTO;
}): Promise<AppNotificationsList> {
  const result = await repoListAppNotifications({
    user_id: params.user_id,
    unread_only: params.query.unread_only,
    include_muted: params.query.include_muted,
    include_expired: params.query.include_expired,
    limit: params.query.limit,
  });
  const profile = await resolveAccessProfile(params.user_id);
  if (profile === null) {
    result.items = result.items.map((item) => item.action_url === null ? item : {
      ...item,
      action_url: null,
      action_label: null,
      action_available: false,
      action_unavailable_reason: "ACCESS_UNAVAILABLE" as const,
    });
    return result;
  }
  if (profile.is_superadmin) return result;
  const allowedByModule = new Map(profile.modules.map((entry) => [entry.module_key, entry.allowed]));
  result.items = result.items.map((item) => {
    const moduleKey = item.module_key ?? resolveModuleKeyForPath(item.action_url ?? undefined);
    if (item.action_url && !moduleKey) {
      return {
        ...item,
        action_url: null,
        action_label: null,
        action_available: false,
        action_unavailable_reason: "ACCESS_UNAVAILABLE" as const,
      };
    }
    if (moduleKey && allowedByModule.get(moduleKey) !== true) {
      return {
        ...item,
        action_url: null,
        action_label: null,
        action_available: false,
        action_unavailable_reason: "FORBIDDEN" as const,
      };
    }
    if (item.state === "EXPIRED") {
      return {
        ...item,
        action_url: null,
        action_label: null,
        action_available: false,
        action_unavailable_reason: "EXPIRED" as const,
      };
    }
    return item;
  });
  // A planning reader who cannot enter ADV may inspect only the changes on
  // deposits routed personally to them. Never reactivate an unavailable sales URL.
  if (allowedByModule.get("planning") === true && roleHasPlanningCapability(params.user_role, "read")) {
    const ids = result.items.filter(item => item.state !== "EXPIRED" && item.user_id === params.user_id
      && item.action_unavailable_reason === "FORBIDDEN" && item.kind === "commercial.client-demand.received"
      && item.entity_type === "CLIENT_DEMAND_DEPOSIT" && item.module_key === "commandes-clients"
    ).map(item => item.id);
    if (ids.length > 0) {
      try {
        const impacts = await listDepositImpacts(params.user_id,ids);
        result.items = result.items.map(item => {
          const impact = impacts.get(item.id);
          if (!impact) return item;
          const urgent = impact.advances > 0;
          const title = urgent ? "Demande client avancée"
            : impact.change_count ? "Échéances client à examiner"
            : impact.submitted ? "Dépôt client inchangé" : "Dépôt client à qualifier";
          const line = impact.lines[0];
          const summary = urgent && line
            ? "Avance de " + Math.max(line.advance_days ?? 0,line.commitment_advance_days ?? 0)
              + " j · " + (line.order_number ?? line.reference)
            : impact.change_count + (impact.change_count > 1 ? " variations" : " variation");
          return { ...item, title, message: impact.source_version + " · " + summary,
            severity: urgent ? "warning" as const : "info" as const, planning_impact: impact };
        });
      } catch {
        // Loss of an optional comparison must not hide other workshop alerts.
        logger.warn("demand_planning_notification_detail_unavailable", {count: ids.length});
      }
    }
  }
  return result;
}

export async function svcMarkAppNotificationRead(params: {
  user_id: number;
  notification_id: string;
}): Promise<AppNotification | null> {
  return repoMarkAppNotificationRead({
    user_id: params.user_id,
    notification_id: params.notification_id,
    read_by: params.user_id,
  });
}

export async function svcMarkAllAppNotificationsRead(params: { user_id: number }): Promise<{ updated: number }> {
  return repoMarkAllAppNotificationsRead({
    user_id: params.user_id,
    read_by: params.user_id,
  });
}

async function auditNotificationState(
  tx: PoolClient,
  context: AccessAuditContext,
  action: string,
  notificationId: string,
  details: Record<string, unknown>
) {
  await repoInsertAuditLog({
    user_id: context.user_id,
    body: {
      event_type: "ACTION",
      action,
      page_key: "notifications",
      entity_type: "app_notification",
      entity_id: notificationId,
      path: context.path,
      client_session_id: context.client_session_id,
      details,
    },
    ip: context.ip,
    user_agent: context.user_agent,
    device_type: context.device_type,
    os: context.os,
    browser: context.browser,
    tx,
  });
}

export async function svcMuteAppNotification(params: {
  user_id: number;
  notification_id: string;
  muted_until: string;
  audit: AccessAuditContext;
}): Promise<AppNotification> {
  const until = new Date(params.muted_until);
  const now = Date.now();
  if (!Number.isFinite(until.getTime()) || until.getTime() <= now || until.getTime() > now + 30 * 86_400_000) {
    throw new HttpError(
      400,
      "NOTIFICATION_MUTE_WINDOW_INVALID",
      "La mise en sourdine doit se terminer dans les 30 prochains jours."
    );
  }
  return withNotificationTransaction(async (tx) => {
    const current = await repoGetNotificationForUpdate(tx, params);
    if (!current) {
      throw new HttpError(404, "NOTIFICATION_NOT_FOUND", "Notification introuvable.");
    }
    const updated = await repoMuteNotification(tx, params);
    await auditNotificationState(tx, params.audit, "NOTIFICATION_MUTED", params.notification_id, {
      muted_until: params.muted_until,
      entity_type: current.entity_type,
      entity_id: current.entity_id,
    });
    return updated!;
  });
}

export async function svcEscalateAppNotification(params: {
  user_id: number;
  notification_id: string;
  level: number;
  audit: AccessAuditContext;
}): Promise<AppNotification> {
  return withNotificationTransaction(async (tx) => {
    const current = await repoGetNotificationForUpdate(tx, params);
    if (!current) {
      throw new HttpError(404, "NOTIFICATION_NOT_FOUND", "Notification introuvable.");
    }
    const updated = await repoEscalateNotification(tx, params);
    if (params.level > current.escalation_level) {
      await auditNotificationState(tx, params.audit, "NOTIFICATION_ESCALATED", params.notification_id, {
        previous_level: current.escalation_level,
        next_level: params.level,
        entity_type: current.entity_type,
        entity_id: current.entity_id,
      });
    }
    return updated!;
  });
}

export async function svcSendErrorReport(report: ErrorReport, audit: AccessAuditContext) {
  const author = audit.user_id;
  if (!author) throw new HttpError(401, "UNAUTHORIZED", "Reconnectez-vous avant l’envoi.");
  const key = "report:" + author + ":" + report.reportId;
  const fingerprint = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  return withNotificationTransaction(async tx => {
    const { reporter, replay, recent, admins } = await repoPrepareErrorReport(tx, author, key);
    if (!reporter) throw new HttpError(403, "REPORT_ACCOUNT", "Compte inactif. Reconnectez-vous.");
    if (replay) {
      if (replay !== fingerprint) throw new HttpError(409, "REPORT_CHANGED", "Ce signalement a déjà été envoyé avec un autre contenu.");
      return { reportId: report.reportId, replayed: true };
    }
    if (recent >= 10) throw new HttpError(429, "REPORT_LIMIT", "Plusieurs signalements viennent de partir. Réessayez dans dix minutes.");
    if (!admins.length) throw new HttpError(503, "REPORT_NO_RECIPIENT", "Aucun administrateur disponible. Réessayez plus tard.");
    const plan = report.kind === "MISSING_PLAN";
    const title = (plan ? "Plan demandé" : "Erreur signalée") + " · " + report.module;
    const where = [report.screen, report.tab, report.ofNumber, report.phase == null ? null : "Phase " + report.phase].filter(Boolean).join(" · ");
    const name = cleanReportText(reporter.username);
    const message = [
      where, report.message,
      ...(report.requestId ? ["Référence CERP " + report.requestId] : []),
      [name && !name.includes("[") ? name : "Compte " + author, report.build].filter(Boolean).join(" · "),
    ].join("\n");
    const result = await repoCreateAppNotifications({
      tx, user_ids:admins, kind:REPORT_KIND, title, message, severity:"warning", dedupe_key:key,
      entity_type:"ERP_REPORTER", entity_id:author,
      // Never forward a user-supplied link to a privileged recipient.
      action_url:report.ofId ? "/production/of/" + report.ofId + (plan ? "?tab=documents" : "") : null,
      action_label:report.ofId ? (plan ? "Voir les documents" : "Ouvrir l’OF") : null,
      module_key:report.ofId ? "production" : null, payload:{reportId:report.reportId, fingerprint},
    });
    if (result.length !== admins.length) throw new HttpError(409, "REPORT_CONFLICT", "Envoi interrompu. Réessayez le même signalement.");
    await auditNotificationState(tx, { ...audit, path:"/notifications/reports" }, "ERP_REPORT_SENT", result[0].id,
      { report_id:report.reportId, kind:report.kind, recipients:result.length });
    return { reportId:report.reportId, replayed:false };
  });
}
