import { INDEPENDENT_OF_SQL } from "./independent-of.sql";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import type { StationContext } from "../middlewares/station-authorization.middleware";

/** Account, then device and session: matches recovery and identification. */
export async function authorizeCuttingTx(
  tx: PoolClient,
  station: StationContext,
  ofId: number,
  operationId: string,
) {
  const account = (await tx.query(`SELECT id FROM public.users
    WHERE id=$1 AND status='Active' AND NOT mfa_reenrollment_required FOR SHARE`, [station.user.id])).rows[0];
  if (!account) throw new HttpError(401, "STATION_ACCOUNT_RECOVERY_REQUIRED", "Terminez la récupération du compte avant de reprendre le poste.");
  const device = (
    await tx.query(
      `SELECT status FROM public.production_devices WHERE id=$1::uuid FOR SHARE`,
      [station.device_id],
    )
  ).rows[0];
  if (!device || device.status !== "ACTIVE")
    throw new HttpError(
      403,
      "STATION_DEVICE_DISABLED",
      "Ce poste n’est plus autorisé.",
    );
  const session = (
    await tx.query(
      `SELECT user_id,machine_id,
    state='ACTIVE' AND expires_at>clock_timestamp() AND last_activity_at>clock_timestamp()-make_interval(secs=>$2) AS usable
    FROM public.operator_device_sessions WHERE id=$1::uuid AND device_id=$3::uuid FOR SHARE`,
      [station.session_id, station.auto_lock_seconds, station.device_id],
    )
  ).rows[0];
  if (
    !session?.usable ||
    Number(session.user_id) !== station.user.id ||
    session.machine_id !== station.machine_id
  )
    throw new HttpError(
      401,
      "STATION_SESSION_LOCKED",
      "Identifiez-vous à nouveau sur le poste avant de reprendre la découpe.",
    );
  await assertCuttingTarget(tx, ofId, operationId);
}

export async function assertCuttingTarget(
  tx: Pick<PoolClient, "query">,
  ofId: number,
  operationId: string,
) {
  const op = (
    await tx.query(
      `SELECT op.machine_id,EXISTS(SELECT 1 FROM public.of_material_needs n
    WHERE n.of_id=op.of_id AND n.operation_id=op.id AND n.need_kind='MATIERE' AND n.superseded_at IS NULL
      AND n.technical_version_id=o.piece_technique_version_id) AS material_operation
    FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id WHERE op.of_id=$1 AND op.id=$2::uuid AND ${INDEPENDENT_OF_SQL}
      AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))`,
      [ofId, operationId],
    )
  ).rows[0];
  if (!op?.material_operation)
    throw new HttpError(
      404,
      "STATION_CUTTING_OPERATION_UNKNOWN",
      "Cette opération ne comporte pas de débit matière préparé.",
    );
  return (op.machine_id as string | null) ?? null;
}

export async function assertCuttingRead(
  _station: StationContext,
  ofId: number,
  operationId: string,
) {
  return assertCuttingTarget(pool, ofId, operationId);
}

export async function assertCuttingPointageTargetTx(
  tx: Pick<PoolClient, 'query'>, station: StationContext,
  ofId: number, operationId: string, pointageId: string,
) {
  const found = await tx.query(`SELECT id FROM public.production_pointages
    WHERE id=$1::uuid AND of_id=$2 AND operation_id=$3::uuid AND operator_user_id=$4`,
    [pointageId, ofId, operationId, station.user.id]);
  if (!found.rows.length) throw new HttpError(403, 'STATION_CUTTING_POINTAGE_FORBIDDEN',
    'Ce pointage ne correspond pas à votre découpe sur cet OF.');
}

export async function cuttingPointageTx(
  tx: PoolClient,
  station: StationContext,
  ofId: number,
  operationId: string,
) {
  const row = (
    await tx.query(
      `SELECT p.id::text FROM public.production_pointages p
    JOIN public.of_operations op ON op.id=p.operation_id AND op.of_id=p.of_id
    WHERE p.of_id=$1 AND p.operation_id=$2::uuid AND p.operator_user_id=$3 AND p.status='RUNNING'
      AND p.activity_code='PRODUCTION' AND (op.machine_id IS NULL OR p.machine_id=op.machine_id)
    FOR SHARE OF p`,
      [ofId, operationId, station.user.id],
    )
  ).rows[0];
  if (!row)
    throw new HttpError(
      409,
      "STATION_CUTTING_POINTAGE_REQUIRED",
      "Démarrez la découpe sur ce poste avant d’enregistrer la matière.",
    );
  return row.id as string;
}
