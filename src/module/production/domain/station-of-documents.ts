import { roleHasGedCapability } from "../../ged/domain/ged-policy";
import { roleHasStationCapability } from "./station";

type Actor = { id: number; role: string | null };
type Raw = Record<string, unknown>;

// The station route already checks a live session and the Production module.
// An unrelated ERP login must not inherit the previous badge's attachments.
export function stationMayReadOfFiles(operator: Actor, login?: Actor | null) {
  return !!login && login.id === operator.id && operator.id > 0 &&
    roleHasStationCapability(operator.role, "read_dossier") &&
    roleHasGedCapability(login.role, "read") && roleHasGedCapability(login.role, "download");
}

const roles = new Set(["PLAN_CLIENT", "PLAN_FABRICATION", "GAMME_DOC", "FICHE_REGLAGE", "PLAN_CONTROLE", "OF_DOSSIER"]);
const formats = new Set(["application/pdf", "image/png", "image/jpeg"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Only an internal attachment belonging to this machine may be opened.
// The download endpoint checks Production access and the association again.
export function stationMachineFilePath(machineId: unknown, document: Raw) {
  if (typeof machineId !== "string" || !uuid.test(machineId) || document.machine_id !== machineId ||
      typeof document.id !== "string" || !uuid.test(document.id) || document.stored !== true ||
      typeof document.mime_type !== "string" || !formats.has(document.mime_type) ||
      typeof document.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(document.sha256)) return null;
  const bytes = Number(document.size_bytes);
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 52428800) return null;
  return `/production/machines/${machineId}/documents/${document.id}/download`;
}

// Only a pinned version id is a valid download reference. Never expose a row
// by spreading JSON, or use a client-supplied path, title, or document id.
export function stationOfFiles(rows?: readonly Raw[] | null) {
  const seen = new Set<string>();
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: Raw) => {
    if (!row || typeof row !== "object") return [];
    const { id, role, original_name: name, mime_type: mime, sha256, version_number: version } = row;
    const bytes = Number(row.size_bytes);
    if (typeof id !== "string" || !uuid.test(id) || seen.has(id)
      || typeof role !== "string" || !roles.has(role)
      || typeof mime !== "string" || !formats.has(mime)
      || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)
      || typeof name !== "string" || !name.trim()
      || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
      || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 52428800) return [];
    seen.add(id);
    return [{
      id, role, version_number: version, label: typeof row.label === "string" ? row.label : null,
      file_name: name, mime_type: mime, size_bytes: bytes, sha256,
      download_path: `/ged/versions/${id}/content`,
    }];
  });
}
