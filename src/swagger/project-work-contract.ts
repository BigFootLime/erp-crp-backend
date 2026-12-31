import {
  PO_PRIORITIES, PO_WP_STATUSES, PO_WP_TYPES,
} from "../module/project-office/validators/project-office.validators";

type Operation = Record<string, unknown>;
const id = { type: "string", format: "uuid" };
const positive = { type: "integer", minimum: 1 };
const status = { type: "string", enum: [...PO_WP_STATUSES] };
const type = { type: "string", enum: [...PO_WP_TYPES] };
const hours = { type: "number", minimum: 0, maximum: 100_000, nullable: true };
const day = { type: "string", format: "date", nullable: true };
const query = (name: string, schema: Operation, required = false) => ({ name, in: "query", required, schema });
const pagination = [
  query("page", { ...positive, default: 1 }),
  query("pageSize", { ...positive, maximum: 200, default: 50 }),
];

export function projectWorkOperation(key: string, operation: Operation): Operation {
  const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  if (key === "get /project-office/projects/{id}/evidence") {
    return { ...operation, summary: "Consulter les preuves du projet",
      parameters: [...parameters, ...pagination, query("work_package_id", id)] };
  }

  const rights = "can_write reflète le droit de modifier les tâches du projet. Le serveur revérifie les droits à chaque écriture.";
  if (key === "get /project-office/work-packages") {
    return { ...operation, summary: "Rechercher les tâches du projet",
      description: rights + " Le filtre open exclut les tâches terminées ou annulées. late limite ces tâches ouvertes aux échéances antérieures au jour courant.",
      parameters: [...parameters, ...pagination, query("project_id", id, true), query("q", { type: "string", maxLength: 200 }),
        query("focus", { type: "string", enum: ["open", "late"] }), query("status", status), query("type", type),
        query("assignee_id", positive), query("parent_id", id)] };
  }
  if (["get /project-office/work-packages/{id}", "get /project-office/projects/{id}/gantt",
    "get /project-office/projects/{id}/kanban"].includes(key)) {
    return { ...operation, description: rights };
  }
  if (key !== "patch /project-office/work-packages/{id}") return operation;
  return {
    ...operation, summary: "Modifier une tâche du projet",
    description: "Envoyer au moins un champ à modifier. Passer au statut DONE sans préciser le pourcentage fixe l’avancement à 100 %.",
    responses: { ...operation.responses as Operation,
      "409": { description: "PO_WP_CHANGED si la tâche a changé depuis la lecture. Actualiser avant de reprendre la modification." } },
    requestBody: { required: true, content: { "application/json": { schema: {
      type: "object", minProperties: 1, additionalProperties: false,
      not: { required: ["expected_updated_at"], maxProperties: 1, type: "object" },
      properties: {
        expected_updated_at: { type: "string", minLength: 1, maxLength: 64,
          description: "Valeur exacte de updated_at à la dernière lecture. Ne pas reformater cette valeur." },
        parent_id: { ...id, nullable: true }, title: { type: "string", minLength: 1, maxLength: 300 },
        description: { type: "string", maxLength: 20_000, nullable: true }, type, status,
        priority: { type: "string", enum: [...PO_PRIORITIES] }, assignee_id: { ...positive, nullable: true },
        start_date: day, due_date: day, progress_percent: { type: "integer", minimum: 0, maximum: 100 },
        estimated_hours: hours, spent_hours: hours,
      },
    } } } },
  };
}
