import { renderWorkshopTable } from "../../../shared/pdf/workshop-document-blocks";
import { drawCerpRawBlock, drawCerpRawSection, renderCerpRawBody } from "../../../shared/pdf/raw-document-body";
import { currentPdfPresentation } from "../../../shared/pdf/document-theme";
import { documentColors } from "../../../shared/pdf/document-appearance";
const C = documentColors("systeme");
import { HttpError } from "../../../utils/httpError";
import { repoGetProjectById, repoListActivity } from "../repository/project-office.repository";
import { repoGetProjectStats } from "../repository/project-office-report.repository";
import {
  repoListActions,
  repoListRisks,
} from "../repository/project-office-registers.repository";
import { repoListAllWorkPackages, repoListMilestones } from "../repository/project-office-work.repository";
import type { Actor } from "../types/project-office.types";
import { requireProjectAccess } from "./project-office-access.service";

const WP_STATUS_LABELS: Record<string, string> = {
  BACKLOG: "Backlog", READY: "Prêt", IN_PROGRESS: "En cours", REVIEW: "Relecture",
  BLOCKED: "Bloqué", DONE: "Terminé", CANCELLED: "Annulé",
};

export async function buildStatusReport(actor: Actor, projectId: string) {
  await requireProjectAccess(actor, projectId, "read");
  const project = await repoGetProjectById(projectId);
  if (!project) throw new HttpError(404, "PO_PROJECT_NOT_FOUND", "Projet introuvable.");
  const [stats, workPackages, milestones, risks, actions, activity] = await Promise.all([
    repoGetProjectStats(projectId),
    repoListAllWorkPackages(projectId),
    repoListMilestones(projectId),
    repoListRisks(projectId),
    repoListActions(projectId),
    repoListActivity({ project_id: projectId, limit: 15 }),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const late = workPackages.filter(
    (w) => w.due_date && w.due_date < today && !["DONE", "CANCELLED"].includes(w.status)
  );
  // Santé simple et lisible : rouge si retard ou risque critique ouvert, orange si bloqué, sinon vert.
  const criticalRisk = risks.some((r) => r.status === "OPEN" && r.severity >= 16);
  const health: "GREEN" | "ORANGE" | "RED" =
    late.length > 0 || criticalRisk ? "RED" : stats.wp_blocked > 0 || stats.risks_open > 0 ? "ORANGE" : "GREEN";
  return {
    generated_at: new Date().toISOString(),
    project,
    health,
    stats,
    late_work_packages: late,
    milestones,
    risks_open: risks.filter((r) => r.status === "OPEN"),
    actions_open: actions.filter((a) => a.status === "OPEN" || a.status === "IN_PROGRESS"),
    recent_activity: activity,
  };
}

type StatusReport = Awaited<ReturnType<typeof buildStatusReport>>;

export function statusReportToMarkdown(r: StatusReport): string {
  const l: string[] = [];
  l.push(`# Rapport de statut · ${r.project.name} (${r.project.code})`);
  l.push("");
  l.push(`Généré le ${r.generated_at.slice(0, 16).replace("T", " ")} · Statut projet : ${r.project.status} · Santé : ${r.health}`);
  l.push("");
  l.push(`## Synthèse`);
  l.push("");
  l.push(`| Indicateur | Valeur |`);
  l.push(`|---|---|`);
  l.push(`| Tâches totales | ${r.stats.wp_total} |`);
  l.push(`| Tâches ouvertes | ${r.stats.wp_open} |`);
  l.push(`| Tâches en retard | ${r.stats.wp_late} |`);
  l.push(`| Tâches bloquées | ${r.stats.wp_blocked} |`);
  l.push(`| Tâches terminées | ${r.stats.wp_done} |`);
  l.push(`| Risques ouverts | ${r.stats.risks_open} |`);
  l.push(`| Actions ouvertes | ${r.stats.actions_open} |`);
  l.push("");
  if (r.late_work_packages.length) {
    l.push(`## Tâches en retard`);
    l.push("");
    for (const w of r.late_work_packages) l.push(`- **${w.code}** ${w.title} · Échéance ${w.due_date}, statut ${WP_STATUS_LABELS[w.status] ?? w.status}`);
    l.push("");
  }
  l.push(`## Jalons`);
  l.push("");
  if (!r.milestones.length) l.push(`_Aucun jalon._`);
  for (const m of r.milestones) l.push(`- ${m.name} · ${m.due_date ?? "sans date"} (${m.status})`);
  l.push("");
  l.push(`## Risques ouverts`);
  l.push("");
  if (!r.risks_open.length) l.push(`_Aucun risque ouvert._`);
  for (const k of r.risks_open) l.push(`- **${k.title}** · Sévérité ${k.severity} (P${k.probability}×I${k.impact})${k.mitigation ? ` · Mesure prévue : ${k.mitigation}` : ""}`);
  l.push("");
  l.push(`## Actions correctives ouvertes`);
  l.push("");
  if (!r.actions_open.length) l.push(`_Aucune action ouverte._`);
  for (const a of r.actions_open) l.push(`- **${a.title}** (${a.source_type}) · ${a.status}${a.due_date ? `, échéance ${a.due_date}` : ""}`);
  l.push("");
  l.push(`## Activité récente`);
  l.push("");
  for (const act of r.recent_activity.slice(0, 10)) {
    l.push(`- ${act.created_at.slice(0, 16).replace("T", " ")} · ${act.actor_username ?? `user#${act.actor_id}`} · ${act.entity_type}/${act.action}`);
  }
  l.push("");
  return l.join("\n");
}

function dateForReport(iso?: string | null) {
  return iso ? iso.replace(/^(\d{4})-(\d{2})-(\d{2})/, "$3/$2/$1") : "Sans date";
}

export function statusReportToPdf(r: StatusReport): Promise<Buffer> {
  const view = currentPdfPresentation("Rapport de statut projet", "systeme");
  const current = !view.legacy && view.archiveCharter !== "module-v1";
  const health = { GREEN: "Sur la bonne voie", ORANGE: "À surveiller", RED: "En alerte" }[r.health] ?? r.health;
  const generated = r.generated_at.slice(0, 16).replace("T", " ");
  const milestones = { PLANNED: "Planifié", REACHED: "Atteint", MISSED: "Manqué", CANCELLED: "Annulé" };
  const actions = { OPEN: "Ouverte", IN_PROGRESS: "En cours", DONE: "Terminée", CANCELLED: "Annulée" };
  const sources = { AUDIT: "Audit", BUG: "Anomalie", RISK: "Risque", SECURITY: "Sécurité", USER_FEEDBACK: "Retour utilisateur", OTHER: "Autre" };
  return renderCerpRawBody({ module:"systeme",documentType:"Rapport de statut projet",name:r.project.name,code:r.project.code,
    status: current ? health : r.health, generatedAt: current ? dateForReport(generated) : generated, title:"Rapport de statut "+r.project.code,
    subject:"Synthèse, jalons, risques et actions du projet",creationDate:new Date(r.generated_at) }, doc=>{

    if (!current) {
      doc.moveDown(0.2);
      doc.fontSize(10).fillColor(C.steel).text(`${r.project.code} · généré le ${generated} · santé : ${r.health}`);
      doc.moveDown();
    }

    const kv: [string, string][] = [
      ["Tâches totales", String(r.stats.wp_total)],
      ["Tâches ouvertes", String(r.stats.wp_open)],
      ["Tâches en retard", String(r.stats.wp_late)],
      ["Tâches bloquées", String(r.stats.wp_blocked)],
      ["Tâches terminées", String(r.stats.wp_done)],
      ["Risques ouverts", String(r.stats.risks_open)],
      ["Actions ouvertes", String(r.stats.actions_open)],
    ];
    if (drawCerpRawBlock(doc, ctx => {
      ctx.legalStrip(kv.slice(0, 4).map(([label, value]) => ({ label, value })));
      ctx.legalStrip(kv.slice(4).map(([label, value]) => ({ label, value })));
      renderWorkshopTable(ctx, {
        title: "Tâches en retard", bodySize: 9.5, padding: 6,
        columns: [
          { key: "code", label: "Code", flex: 1.2, bold: true },
          { key: "title", label: "Tâche", flex: 3.5 },
          { key: "due", label: "Échéance", flex: 1.3, align: "right" },
        ],
        rows: r.late_work_packages.map(w => ({ cells: {
          code: w.code, title: w.title, due: dateForReport(w.due_date),
        } })),
        emptyLabel: "Aucune.",
      });
      renderWorkshopTable(ctx, {
        title: "Jalons", bodySize: 9.5, padding: 6,
        columns: [
          { key: "title", label: "Jalon", flex: 3.5, bold: true },
          { key: "date", label: "Échéance", flex: 1.2 },
          { key: "status", label: "Statut", flex: 1.3 },
        ],
        rows: r.milestones.map(m => ({ cells: {
          title: m.name, date: dateForReport(m.due_date), status: milestones[m.status] ?? m.status,
        } })),
        emptyLabel: "Aucun jalon.",
      });
      renderWorkshopTable(ctx, {
        title: "Risques ouverts", bodySize: 9.5, padding: 6,
        columns: [
          { key: "title", label: "Risque", flex: 3.5, bold: true },
          { key: "severity", label: "Sévérité", flex: 1.2 },
          { key: "rating", label: "Cotation", flex: 1.3 },
        ],
        rows: r.risks_open.map(k => ({ cells: {
          title: k.title, severity: String(k.severity), rating: `P${k.probability}×I${k.impact}`,
        } })),
        emptyLabel: "Aucun.",
      });
      renderWorkshopTable(ctx, {
        title: "Actions ouvertes", bodySize: 9.5, padding: 6,
        columns: [
          { key: "title", label: "Action", flex: 3.5, bold: true },
          { key: "source", label: "Source", flex: 1.2 },
          { key: "status", label: "Statut", flex: 1.3 },
        ],
        rows: r.actions_open.map(a => ({ cells: {
          title: a.title, source: sources[a.source_type] ?? a.source_type, status: actions[a.status] ?? a.status,
        } })),
        emptyLabel: "Aucune.",
      });
    })) return;
    drawCerpRawSection(doc, "Synthèse", "systeme");
    doc.fontSize(10);
    for (const [k, v] of kv) doc.text(`${k} : ${v}`);
    doc.moveDown();

    const section = (title: string, lines: string[], empty: string) => {
      drawCerpRawSection(doc, title, "systeme");
      doc.fontSize(10);
      if (!lines.length) doc.fillColor("#777").text(empty).fillColor("#000");
      for (const line of lines) doc.text(`• ${line}`);
      doc.moveDown();
    };
    section("Tâches en retard", r.late_work_packages.map((w) => `${w.code} ${w.title} · Échéance ${w.due_date}`), "Aucune.");
    section("Jalons", r.milestones.map((m) => `${m.name} · ${m.due_date ?? "sans date"} (${m.status})`), "Aucun jalon.");
    section("Risques ouverts", r.risks_open.map((k) => `${k.title} · Sévérité ${k.severity} (P${k.probability}×I${k.impact})`), "Aucun.");
    section("Actions ouvertes", r.actions_open.map((a) => `${a.title} (${a.source_type}) · ${a.status}`), "Aucune.");

  });
}
