import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { stationOfFiles } from "../domain/station-of-documents";
import { HttpError } from "../../../utils/httpError";
import { roleHasGedCapability } from "../../ged/domain/ged-policy";
import type { StationContext } from "../middlewares/station-authorization.middleware";
import { repoOperationInspection, repoOperationFiles } from "../repository/operation-inspection.repository";

type Actor = { id: number; role?: string | null };

/** The ERP and station routes each check their own read permission. The PDF
 * and GED endpoints then re-authorize the actual bytes and record the access. */
export async function resolveOperationInspection(
  ofId:number, operationId:string, actor: Actor | undefined, station: StationContext | null,
) {
  if (!actor || (station && station.user.id !== actor.id)) {
    throw new HttpError(403, "INSPECTION_OPERATOR_MISMATCH", "Rouvrez le poste avec votre compte CERP.");
  }
  const row=await repoOperationInspection(ofId, operationId);
  if (!row) {
    throw new HttpError(404,"INSPECTION_OPERATION_UNKNOWN","Cette phase n’est plus disponible. Actualisez le dossier de l’OF.");
  }
  if (row.imports && (!roleHasGedCapability(actor.role, "read") || !roleHasGedCapability(actor.role, "download")
      || !(station ? station.canReadGed : await canAccessDocuments(actor.id)))) {
    throw new HttpError(403,"INSPECTION_ACCESS_REQUIRED","Demandez l’accès aux documents de cet OF.");
  }
  const file = row.imports === 0 ? row.generated :
    row.imports === 1 && row.applicable.length === 1 ? row.applicable[0] : null;
  if (!file || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
    throw new HttpError(409,"OPERATION_INSPECTION_UNAVAILABLE","Demandez aux méthodes de vérifier la fiche d’autocontrôle de cet OF.");
  }
  return { of_id: ofId, operation_id: operationId, file };
}


async function canAccessDocuments(userId: number) {
  const profile=await resolveAccessProfile(userId);
  return profile?.is_superadmin || profile?.modules.some(m=>m.module_key==="ged" && m.allowed);
}

export async function resolveOperationFiles(ofId: number, operationId: string, actor: Actor | undefined) {
  if (!actor || !roleHasGedCapability(actor.role,"read") || !roleHasGedCapability(actor.role,"download") ||
      !(await canAccessDocuments(actor.id))) {
    throw new HttpError(403,"OPERATION_DOCUMENT_ACCESS","Demandez l’accès aux documents de cet OF.");
  }
  const rows=await repoOperationFiles(ofId,operationId);
  if (!rows) throw new HttpError(404,"OPERATION_FILES_UNKNOWN","Cette phase a changé. Rouvrez l’OF.");
  const byVersion=new Map(rows.map(row=>[row.id,row.document_id]));
  const files=stationOfFiles(rows).map(file=>({
    id:byVersion.get(file.id), version_id:file.id, version_number:file.version_number,
    role:file.role, mime_type:file.mime_type, original_name:file.file_name, sha256:file.sha256,
  }));
  return {of_id:ofId, operation_id:operationId, files};
}
